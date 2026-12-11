<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from "vue";
import { parseUrl, roomHash, type ParsedUrl, type RoomLink } from "./lib/roomLink";
import { findSavedRoom, renameSavedRoom, listSavedRooms, removeSavedRoom, type SavedRoom } from "./lib/savedRooms";
import { randomRoomId, randomRoomKey } from "./lib/crypto";
import { sanitizeName } from "./lib/text";
import { loadNames } from "./lib/names";
import { useRoom } from "./composables/useRoom";
import ConnectionStatus from "./components/ConnectionStatus.vue";
import ThemeToggle from "./components/ThemeToggle.vue";
import ShareDialog from "./components/ShareDialog.vue";
import ChatPanel from "./components/ChatPanel.vue";
import NotePanel from "./components/NotePanel.vue";
import FilePanel from "./components/FilePanel.vue";

const parsed = parseUrl(location.href);

const mode = ref<"landing" | "room" | "error">(
  parsed.kind === "landing" ? "landing" : parsed.kind === "room" ? "room" : "error",
);
const parseError = ref(parsed.error ?? "");

/** 访客：存档里的通行证优先于（可能已过期的）?invite；只补 pass，不补 key */
function resolveLink(p: ParsedUrl): RoomLink | null {
  const base = p.link;
  if (!base) return null;
  if (base.role !== "guest") return base;
  const saved = findSavedRoom(base.roomId, "guest");
  const pass = base.pass ?? saved?.pass;
  const invite = pass ? undefined : base.invite;
  return { ...base, pass, invite };
}

const link = resolveLink(parsed);
const room = link ? useRoom(link) : null;
const tab = ref<"chat" | "note" | "file">("chat");
const shareOpen = ref(false);
const joinLink = ref("");
const joinError = ref("");

/** 落地页「创建房间」旁的可选名字 */
const roomNameDraft = ref("");

/**
 * 房间标题用的名字。必须是 ref：`link` 是初始化时解析一次的常量，
 * 全项目没有 hashchange 监听，改 `location.hash` 不会让它重新求值。
 */
const roomName = ref(link?.name ?? "");

/** 头部「我的名字 · 对方称呼」的编辑态 */
const editingNames = ref(false);
const draftMine = ref("");
const draftRemark = ref("");

/** 头部房间名的编辑态（只有房主能改）；与称呼编辑态互斥 */
const editingRoomName = ref(false);
const draftRoomName = ref("");

/** 编辑态一打开就聚焦，否则点掉标题后焦点落在 body，第一次按键会丢 */
const roomNameInput = ref<HTMLInputElement | null>(null);
const mineInput = ref<HTMLInputElement | null>(null);

function openNameEditor(): void {
  // 切走房间名编辑态之前先提交，别把用户刚打的字丢掉
  if (editingRoomName.value) commitRoomName();
  draftMine.value = room?.myName.value ?? "";
  draftRemark.value = room?.remark.value ?? "";
  editingNames.value = true;
  void nextTick(() => mineInput.value?.focus());
}

function commitNames(): void {
  if (!editingNames.value) return;
  if (!room) return;
  room.setMyName(draftMine.value);
  room.setRemark(draftRemark.value);
  editingNames.value = false;
}

/**
 * 失焦提交（规格要求「回车或失焦提交」）。
 * 两个 input 并排，焦点从「我的名字」跳到「备注」也会 blur——
 * 只有焦点真的离开 `.name-editor` 才算提交。
 */
function onNamesBlur(e: FocusEvent): void {
  if (!editingNames.value) return;
  const next = e.relatedTarget as Element | null;
  if (next && typeof next.closest === "function" && next.closest(".name-editor")) return;
  commitNames();
}

function cancelNames(): void {
  editingNames.value = false;
}

function onTitleClick(): void {
  if (link?.role !== "host") return;
  // 切走称呼编辑态之前先提交，同上
  if (editingNames.value) commitNames();
  draftRoomName.value = roomName.value;
  editingRoomName.value = true;
  void nextTick(() => roomNameInput.value?.focus());
}

function commitRoomName(): void {
  if (!editingRoomName.value) return;
  const name = sanitizeName(draftRoomName.value);
  roomName.value = name;
  editingRoomName.value = false;
  if (!link) return;
  // 保留 room/key/role，只替换 name。绝不能 location.reload()——
  // 那会重新初始化整个 useRoom，把 WebRTC 连接和聊天记录一起丢掉。
  location.hash = roomHash(link.role, {
    roomId: link.roomId,
    key: link.key,
    name: name || undefined,
    pass: room?.guestPass.value || undefined,
  });
  // 存档里的链接也要跟着改名，否则从落地页回来还是旧名
  renameSavedRoom(link.roomId, name);
}

function cancelRoomName(): void {
  editingRoomName.value = false;
}

onMounted(() => {
  if (mode.value === "room") void room?.init();
});

function createRoom(): void {
  const id = randomRoomId();
  const key = randomRoomKey();
  const name = sanitizeName(roomNameDraft.value);
  location.hash = roomHash("host", { roomId: id, key, name: name || undefined });
  location.reload();
}

function joinRoom(): void {
  joinError.value = "";
  const raw = joinLink.value.trim();
  if (!raw) return;
  try {
    const target = new URL(raw, location.origin);
    const p = parseUrl(target.href);
    if (p.kind !== "room" || !p.link) {
      joinError.value = p.error ?? "链接无法解析";
      return;
    }
    if (p.link.role !== "guest") {
      joinError.value = "这是房主链接，请用对方发给你的访客链接";
      return;
    }
    // 存档/分享出来的链接常常只跟落地页差一个 # 片段，那是同文档导航：
    // mode 只在 setup 时求值一次（没有 hashchange 监听），必须整页重载才会真的进房。
    const sameDoc =
      target.origin === location.origin &&
      target.pathname === location.pathname &&
      target.search === location.search;
    location.href = target.href;
    if (sameDoc) location.reload();
  } catch {
    joinError.value = "不是有效的链接";
  }
}

const title = computed(
  () => roomName.value || (link ? `房间 ${link.roomId.slice(0, 8)}…` : "启聊"),
);

function goHome(): void {
  location.href = location.origin;
}

/** 新标签页打开落地页（当前房间不动）。新标签是全新文档，不触发本页的同文档导航/hashchange 坑 */
function openLandingInNewTab(): void {
  window.open(location.origin, "_blank", "noopener");
}

// ── 落地页「继续上次的房间」────────────────────────────────────────
/** 存档列表只在落地页展示；进房后不再刷新（落地页是整页加载的） */
const savedRooms = ref(listSavedRooms());

function openSaved(r: SavedRoom): void {
  // 目标是同源的、只差 # 片段的 URL 时属同文档导航——项目里没有 hashchange 监听，
  // mode 不会重新求值（见 AGENTS.md），所以必须整页重载。
  // 存档是用户可改的：别的路径/查询就当普通导航，别让 reload 把导航抢掉。
  let sameDoc = false;
  try {
    const u = new URL(r.url);
    sameDoc =
      u.origin === location.origin &&
      u.pathname === location.pathname &&
      u.search === location.search;
  } catch {
    // 坏链接交给 href 的默认行为
  }
  location.href = r.url;
  if (sameDoc) location.reload();
}

function forgetSaved(r: SavedRoom): void {
  removeSavedRoom(r.roomId, r.role);
  savedRooms.value = listSavedRooms();
}

/** 存档 URL 的 # 片段里的房间名（建房/改名时写入）。存档是用户可改的，坏 URL 不能让落地页崩 */
function savedRoomName(r: SavedRoom): string {
  try {
    const hash = new URL(r.url).hash.replace(/^#/, "");
    return (new URLSearchParams(hash).get("name") ?? "").trim();
  } catch {
    return "";
  }
}

/** 列表标题：备注（我起的，最认得出）> 房间名 > 房间 ID 前 8 位 */
function savedLabel(r: SavedRoom): string {
  const role = r.role === "host" ? "房主" : "访客";
  const remark = loadNames(r.roomId, r.role).remark.trim();
  const title = remark || savedRoomName(r) || `${r.roomId.slice(0, 8)}…`;
  return `${title} · ${role}`;
}
</script>

<template>
  <!-- 落地页 -->
  <div v-if="mode === 'landing'" class="landing">
    <div class="corner"><ThemeToggle /></div>
    <div class="card box">
      <img src="/favicon.svg" alt="" class="logo" width="64" height="64" />
      <h1>启聊</h1>
      <p class="small muted tagline">1 对 1 · 点对点加密聊天</p>
      <p class="muted">
        聊天和文件走浏览器直连，不经过服务器；留言加密后暂存，对方查收即开始倒计时删除。
      </p>

      <input
        v-model="roomNameDraft"
        type="text"
        placeholder="房间名称（可选）…"
        autocomplete="off"
      />
      <button class="primary big" @click="createRoom">创建房间</button>

      <div class="divider"><span>或加入别人的房间</span></div>

      <input v-model="joinLink" type="text" placeholder="粘贴访客邀请链接…" @keyup.enter="joinRoom" />
      <button class="big" :disabled="!joinLink.trim()" @click="joinRoom">加入</button>
      <p v-if="joinError" class="err small">{{ joinError }}</p>
      <p class="small muted src-link">
        <a href="https://github.com/oerk/QiChat" target="_blank" rel="noopener noreferrer">源码 · GitHub ↗</a>
      </p>
    </div>

    <div v-if="savedRooms.length" class="saved-rooms">
      <p class="small muted">继续上次的房间</p>
      <div
        v-for="r in savedRooms"
        :key="`${r.roomId}:${r.role}`"
        class="saved-row"
        :data-room="r.roomId"
        :data-role="r.role"
        @click="openSaved(r)"
      >
        <span class="saved-title">{{ savedLabel(r) }}</span>
        <span class="muted small">{{ new Date(r.savedAt).toLocaleDateString() }}</span>
        <button class="saved-del" @click.stop="forgetSaved(r)">删除</button>
      </div>
    </div>
  </div>

  <!-- 链接错误 -->
  <div v-else-if="mode === 'error'" class="landing">
    <div class="card box">
      <h1>链接无效</h1>
      <p class="muted">{{ parseError }}</p>
      <button class="primary big" @click="goHome">回到首页</button>
    </div>
  </div>

  <!-- 房间 -->
  <div v-else class="room">
    <header class="top">
      <div class="left">
        <input
          v-if="editingRoomName"
          ref="roomNameInput"
          v-model="draftRoomName"
          class="room-name-input"
          type="text"
          placeholder="房间名称"
          autocomplete="off"
          @keydown.enter="commitRoomName"
          @keydown.esc="cancelRoomName"
          @blur="commitRoomName"
        />
        <button v-if="editingRoomName" class="name-ok" @click="commitRoomName">确定</button>
        <strong
          v-else
          class="title"
          :class="{ editable: link?.role === 'host' }"
          @click="onTitleClick"
        >
          {{ title }}
        </strong>
        <ConnectionStatus v-if="room" :state="room.state.value" :error="room.signalError.value" />
        <template v-if="room">
          <span
            v-if="!editingNames"
            class="whoami small muted"
            title="点击设置称呼"
            @click="openNameEditor"
          >
            {{ room.myLabel.value }} · {{ room.peerLabel.value }}
          </span>
          <span v-else class="name-editor">
            <input
              ref="mineInput"
              v-model="draftMine"
              class="mine-input"
              type="text"
              placeholder="我的名字"
              autocomplete="off"
              @keydown.enter="commitNames"
              @keydown.esc="cancelNames"
              @blur="onNamesBlur"
            />
            <input
              v-model="draftRemark"
              class="remark-input"
              type="text"
              placeholder="给对方的备注"
              autocomplete="off"
              @keydown.enter="commitNames"
              @keydown.esc="cancelNames"
              @blur="onNamesBlur"
            />
            <button class="name-ok" @click="commitNames">确定</button>
          </span>
        </template>
      </div>
      <div class="right">
        <ThemeToggle />
        <button class="new-room" @click="openLandingInNewTab">新开聊天室</button>
        <button @click="shareOpen = true">分享 / 二维码</button>
        <button
          v-if="link?.role === 'guest'"
          :disabled="room?.noteSyncing.value"
          @click="room?.loadNotes()"
        >
          拉取留言
        </button>
      </div>
    </header>

    <nav class="tabs">
      <button :class="{ on: tab === 'chat' }" @click="tab = 'chat'">聊天</button>
      <button :class="{ on: tab === 'note' }" @click="tab = 'note'; room?.loadNotes()">
        留言
        <span v-if="room && room.notes.value.length" class="badge">
          {{ room.notes.value.length }}
        </span>
      </button>
      <button :class="{ on: tab === 'file' }" @click="tab = 'file'">文件</button>
    </nav>

    <main class="panel">
      <ChatPanel
        v-if="tab === 'chat' && room"
        :items="room.chatItems.value"
        :enabled="room.enabled.value"
        :online="room.connected.value"
        :my-label="room.myLabel.value"
        :peer-label="room.peerLabel.value"
        @send="room.sendText"
      />
      <NotePanel
        v-else-if="tab === 'note' && room"
        :notes="room.notes.value"
        :syncing="room.noteSyncing.value"
        :error="room.noteError.value"
        :role="link?.role ?? ''"
        @send="room.sendNote"
        @refresh="room.loadNotes"
      />
      <FilePanel
        v-else-if="room"
        :transfers="room.transfers.value"
        :enabled="room.enabled.value"
        :online="room.connected.value"
        @send="room.sendFileRequest"
        @cancel="room.cancelTransfer"
      />
    </main>

    <ShareDialog
      v-if="link"
      :open="shareOpen"
      :room-id="link.roomId"
      :room-key="link.key"
      :role="link.role"
      :room-name="roomName"
      @close="shareOpen = false"
    />
  </div>
</template>

<style scoped>
.landing {
  position: relative;
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 24px;
}

.corner {
  position: absolute;
  top: 16px;
  right: 16px;
}

.box {
  width: min(420px, 100%);
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-shadow: var(--shadow);
}

.box h1 {
  margin: 0;
  font-size: 22px;
}

/* 落地页卡片：品牌图标 + 副标题 */
.landing .card .logo {
  display: block;
  margin: 0 auto 10px;
  border-radius: 14px;
}

/* 副标题。类名不能叫 badge —— 全局 .badge 是未读数红点（红底白字 11px），
   <p> 是块级元素，撞上会拉成整条红色横幅 */
.landing .card .tagline {
  margin: -4px 0 16px;
  letter-spacing: 0.06em;
}

/* 卡片底部的源码链接。main.css 里一条 a 规则都没有，不补的话是 UA 默认蓝字下划线 */
.landing .card .src-link {
  text-align: center;
  margin: 4px 0 0;
}
.landing .card .src-link a {
  color: inherit;
  text-decoration: none;
}
.landing .card .src-link a:hover {
  color: var(--accent);
}

/* 落地页：卡片下方的「继续上次的房间」 */
.saved-rooms {
  width: min(420px, 100%);
  margin-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.saved-rooms > p {
  margin: 0;
}

.saved-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel-2);
  cursor: pointer;
}

.saved-row:hover {
  border-color: var(--accent);
}

/* 标题可能很长（备注/房间名最长 32 码点），不截断会把日期和删除按钮挤出行外 */
.saved-row .saved-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.saved-del {
  padding: 3px 8px;
  font-size: 12px;
}

.box p {
  margin: 0;
}

.big {
  padding: 11px 16px;
  font-size: 15px;
}

.divider {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--muted);
  font-size: 13px;
}

.divider::before,
.divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--border);
}

.err {
  color: var(--danger);
  margin: 0;
}

.room {
  height: 100%;
  display: flex;
  flex-direction: column;
  max-width: 900px;
  margin: 0 auto;
  padding: 12px;
  gap: 10px;
}

.top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.left,
.right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.tabs {
  display: flex;
  gap: 6px;
}

.tabs button.on {
  background: var(--accent-2);
  border-color: var(--accent-2);
  color: #04222f;
  font-weight: 600;
}

.badge {
  background: var(--danger);
  color: #fff;
  border-radius: 999px;
  font-size: 11px;
  padding: 1px 6px;
  margin-left: 4px;
}

.whoami {
  cursor: pointer;
  padding: 2px 8px;
  border: 1px dashed var(--border);
  border-radius: 999px;
  white-space: nowrap;
}

.whoami:hover {
  color: var(--accent);
  border-color: var(--accent);
}

.name-editor {
  display: flex;
  align-items: center;
  gap: 6px;
}

.name-editor input {
  width: 104px;
  padding: 3px 6px;
  font-size: 12px;
}

.title.editable {
  cursor: pointer;
}

.title.editable:hover {
  color: var(--accent);
}

.room-name-input {
  width: 160px;
  padding: 3px 6px;
  font-size: 14px;
  font-weight: 600;
}

.panel {
  flex: 1;
  min-height: 0;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}
</style>
