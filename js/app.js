// oVice BGM: 曲はネット上に置き、再生・停止などの操作を ovice_broadcast_message で全員に送る
//
// しくみ
// - 全員が同じ「共有状態」（sync.js）を持つ。操作した人は状態を新しい版にして、全員に送る
// - 音は各自のブラウザが、共有状態に合わせて同じ曲の同じ位置を再生する
// - まとめ役（id が最小の人、動的オブジェクトなら持ち主）が数秒おきに状態を送り、ずれや取りこぼしを直す
// - あとから来た人は「hello」を送り、まとめ役がいまの状態を返す
// - 曲の終わりで次に進むのは、全員が同じ規則で自分で計算する（メッセージは送らない）
// - 置き場所が許可（CORS）を出さない曲は、効果なしの audio で再生する
import {
    emptyState, isNewer, sameVersion, sameContent, sanitizeState, safeUrl, titleFromUrl,
    directMediaUrl, isDriveUrl, DRIVE_UNSUPPORTED, isAutoTitle,
    advanceOnEnd, actPlay, actPause, actSeek, actSelect, actNext, actPrev, actAdd, actRemove,
    actShuffle, actRepeat, actRate, parsePlaylist, stateFromPlaylist, pickLeader, canControl,
} from './sync.js';
import { coverFor, titleFor } from './cover.js';
import { createOviceClient, inOvice } from './ovice.js';

const EV_STATE = 'ovice-bgm:state';
const EV_BEAT = 'ovice-bgm:beat';
const EV_HELLO = 'ovice-bgm:hello';
const BEAT_PLAYING_MS = 10000;   // 再生中のまとめ役の定期連絡
const BEAT_PAUSED_MS = 30000;    // 停止中の定期連絡
const HELLO_RETRY_MS = 4000;
const HELLO_TRIES = 4;
// 再生位置のずれがこれより大きいときだけ合わせ直す（秒）
const DRIFT_LOAD = 0.5;
const DRIFT_ACTION = 0.75;
const DRIFT_BEAT = 1.5;
const PLAYLIST_URL = new URL('music/playlist.json', location.href).href;

const $ = (id) => document.getElementById(id);
// 効果あり（Web Audio を通す。置き場所の許可が要る）と、効果なし（そのまま鳴らす）の 2 つ
const fxAudio = $('audio-element');
const plainAudio = $('audio-plain');
let audio = fxAudio;              // いま使っている方
const fxNote = $('fx-note');
const statusEl = $('status');
const roleEl = $('role');
const fileNameEl = $('file-name');
const coverBg = $('cover-bg');
const canvas = $('visualizer');
const ctx = canvas.getContext('2d');
const unlockBtn = $('unlock-btn');
const seekSlider = $('seek-slider');
const currentTimeEl = $('current-time');
const durationEl = $('duration');
const playBtn = $('play-btn');
const playIcon = $('play-icon');
const pauseIcon = $('pause-icon');
const prevBtn = $('prev-btn');
const nextBtn = $('next-btn');
const volumeSlider = $('volume-slider');
const queueToggle = $('queue-toggle');
const fxToggle = $('fx-toggle');
const themeBtn = $('theme-btn');
const fxPanel = $('fx-panel');
const speedSlider = $('speed-slider');
const panSlider = $('pan-slider');
const bassSlider = $('bass-slider');
const playlistContainer = $('playlist-container');
const playlistEl = $('playlist');
const queueCountEl = $('queue-count');
const shuffleBtn = $('shuffle-btn');
const repeatBtn = $('repeat-btn');
const repeatOneBadge = $('repeat-one-badge');
const addForm = $('add-form');
const addUrl = $('add-url');
const addTitle = $('add-title');

const REPEAT_LABELS = { off: 'オフ', all: '全曲', one: '1曲' };
const REMOVE_ICON = '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';
const themes = [
    { name: 'Sky', r: 56, g: 189, b: 248 },
    { name: 'Emerald', r: 16, g: 185, b: 129 },
    { name: 'Rose', r: 244, g: 63, b: 94 },
    { name: 'Amber', r: 245, g: 158, b: 11 },
    { name: 'Violet', r: 139, g: 92, b: 246 },
];
let currentThemeIndex = 0;
const BAR_ALPHA = 0.6; // 棒の不透明度（0〜1）

// ===== 状態 =====
let S = emptyState();             // 共有状態
let anchorPos = 0;                // S.pos を基準にした、手元での再生位置の起点
let anchorTime = performance.now();
let receivedState = false;        // ほかの人から状態を受け取ったか（受け取ったらプレイリストで上書きしない）
let selfId = inOvice ? null : 'local';
let objectId = '';
let leaderId = null;
let isLeader = false;
let peers = 0;                    // 自分以外の人数
let me = null;                    // 自分の参加者情報
let iCanControl = !inOvice;
let unlocked = false;             // このページで音を出してよいか（一度押されたか）
let autoplayTried = false;
let loadedUrl = null;             // audio に読み込んだ曲の URL
let lastBeat = 0;
let isSeeking = false;
let pendingSeek = null;
let playlistError = '';
const plainUrls = new Set();      // 効果ありで読めなかった（許可がない）曲の URL

fxAudio.volume = plainAudio.volume = parseFloat(volumeSlider.value);

const client = createOviceClient({ onParticipants, onMessage });

// ===== 再生位置 =====
function currentTrack() {
    return S.cur >= 0 ? S.queue[S.cur] : null;
}

function trackDuration() {
    const t = currentTrack();
    if (!t || loadedUrl !== t.url) return NaN;
    const d = audio.duration;
    return isFinite(d) && d > 0 ? d : NaN;
}

// 手元での、いまの再生位置（音が出ていなくても時間で進める）
function logicalPos() {
    let p = S.playing ? anchorPos + ((performance.now() - anchorTime) / 1000) * S.rate : anchorPos;
    const d = trackDuration();
    if (isFinite(d)) p = Math.min(p, d);
    return Math.max(0, p);
}

function setAnchor(pos) {
    anchorPos = pos;
    anchorTime = performance.now();
}

// 音が実際に出ているか
function audioActive() {
    const t = currentTrack();
    return unlocked && t && loadedUrl === t.url && !audio.paused && audio.readyState >= 1;
}

function snapshot() {
    return { ...S, pos: logicalPos() };
}

function packet() {
    return { from: selfId, obj: objectId, s: snapshot() };
}

// ===== 共有状態を手元に反映する =====
// mode: 'load'（読み込み直後）| 'action'（誰かの操作）| 'beat'（定期連絡）
function applyState(next, mode) {
    S = next;
    setAnchor(next.pos);
    render();
    syncAudio(mode);
}

function syncAudio(mode) {
    const track = currentTrack();
    if (!track) {
        if (loadedUrl) {
            loadedUrl = null;
            unloadMedia(fxAudio);
            unloadMedia(plainAudio);
            updateFxNote();
        }
        resetTimeDisplay();
        hideCover();
        updateUnlock();
        return;
    }
    if (loadedUrl !== track.url) {
        loadedUrl = track.url;
        resetTimeDisplay();
        if (isDriveUrl(track.url)) {
            // ドライブは再生を断るので、読み込まずに理由を出す（ほかの人の曲の進みは時間で合わせる）
            unloadMedia(fxAudio);
            unloadMedia(plainAudio);
            audio = fxAudio;
            updateFxNote();
            hideCover();
            fileNameEl.classList.add('error');
            fileNameEl.textContent = `${DRIVE_UNSUPPORTED}: ${displayTitle(track)}`;
            updateUnlock();
            return;
        }
        const plain = plainUrls.has(track.url);
        loadMedia(track.url, plain);
        fileNameEl.classList.remove('error');
        fileNameEl.textContent = displayTitle(track);
        if (plain) hideCover(); // 許可がないので、カバー画像も読めない
        else showCover(track);
        mode = 'load';
    }
    audio.loop = S.repeat === 'one';
    audio.defaultPlaybackRate = S.rate;
    audio.playbackRate = S.rate;
    updateUnlock();
    if (audio.readyState < 1) return; // 読み込み後（loadedmetadata）にもう一度呼ぶ
    const target = logicalPos();
    const limit = mode === 'beat' ? DRIFT_BEAT : mode === 'action' ? DRIFT_ACTION : DRIFT_LOAD;
    if (S.playing) {
        if (!unlocked) {
            tryAutoplay();
            return;
        }
        if (Math.abs(audio.currentTime - target) > limit) audio.currentTime = target;
        if (audio.paused) playAudio();
    } else {
        if (!audio.paused) audio.pause();
        if (Math.abs(audio.currentTime - target) > 0.05) audio.currentTime = target;
    }
}

// 曲を読み込む。plain なら効果なしの audio を使う
function loadMedia(url, plain) {
    const next = plain ? plainAudio : fxAudio;
    unloadMedia(plain ? fxAudio : plainAudio);
    audio = next;
    audio.preload = unlocked ? 'auto' : 'metadata';
    audio.src = url;
    updateFxNote();
}

function unloadMedia(el) {
    if (!el.getAttribute('src')) return;
    el.pause();
    el.removeAttribute('src');
    el.load();
}

function updateFxNote() {
    fxNote.classList.toggle('hidden', !(loadedUrl && audio === plainAudio));
}

// ===== 音を出す =====
let audioContext, analyser, freqData, bassFilter, panner;

function initAudio() {
    if (audioContext) return;
    audioContext = new (window.AudioContext || window.webkitAudioContext)();

    analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    freqData = new Uint8Array(analyser.frequencyBinCount);

    bassFilter = audioContext.createBiquadFilter();
    bassFilter.type = 'lowshelf';
    bassFilter.frequency.value = 200;
    bassFilter.gain.value = parseFloat(bassSlider.value);

    panner = audioContext.createStereoPanner();
    panner.pan.value = parseFloat(panSlider.value);

    const compressor = audioContext.createDynamicsCompressor();
    const source = audioContext.createMediaElementSource(fxAudio);

    // Source -> Filter -> Panner -> Compressor -> Analyser -> Dest
    source.connect(bassFilter);
    bassFilter.connect(panner);
    panner.connect(compressor);
    compressor.connect(analyser);
    analyser.connect(audioContext.destination);

    if (!fxAudio.paused) startVisualizer();
}

function playAudio() {
    if (!audio.getAttribute('src')) return;
    initAudio();
    if (audio === fxAudio && audioContext.state === 'suspended') audioContext.resume();
    const p = audio.play();
    if (p) {
        p.catch((err) => {
            if (err.name === 'NotAllowedError') {
                unlocked = false;
                updateUnlock();
            } else if (err.name !== 'AbortError') {
                console.warn('再生できませんでした:', err);
            }
        });
    }
}

// ブラウザは、ページを一度押すまで音を出させない。押されたら音を出す
function unlock() {
    if (unlocked) return;
    unlocked = true;
    initAudio();
    if (audioContext.state === 'suspended') audioContext.resume();
    audio.preload = 'auto';
    updateUnlock();
    syncAudio('load');
}

// oVice が自動再生を許していれば、押さなくても鳴らせる。だめならボタンを出す
function tryAutoplay() {
    if (autoplayTried || unlocked) return;
    autoplayTried = true;
    initAudio();
    const el = audio;
    const target = logicalPos();
    if (Math.abs(el.currentTime - target) > DRIFT_LOAD) el.currentTime = target;
    el.play().then(async () => {
        // 効果ありの audio は、AudioContext も動かないと音が出ない
        if (el === fxAudio && audioContext.state !== 'running') {
            await Promise.race([audioContext.resume(), new Promise(r => setTimeout(r, 300))]);
        }
        if (el !== fxAudio || audioContext.state === 'running') {
            unlocked = true;
            audio.preload = 'auto';
            updateUnlock();
            syncAudio('load');
        } else {
            el.pause();
        }
    }).catch(() => {});
}

function updateUnlock() {
    unlockBtn.classList.toggle('hidden', unlocked || !currentTrack());
}

unlockBtn.addEventListener('click', unlock);
// ページのどこかを押したら、それで音を出せるようになる
document.addEventListener('click', unlock, true);
document.addEventListener('keydown', (e) => { if (e.key !== 'Escape') unlock(); }, true);

// 2 つの audio のうち、いま使っている方のイベントだけを扱う
function onMedia(type, handler) {
    for (const el of [fxAudio, plainAudio]) {
        el.addEventListener(type, (e) => { if (e.target === audio) handler(e); });
    }
}

onMedia('loadedmetadata', () => {
    updateDuration();
    syncAudio('load');
});
onMedia('durationchange', updateDuration);

onMedia('play', () => {
    if (audio !== fxAudio) return;
    // メディアキーなどページの外から再生された場合も音が出るようにする
    if (audioContext && audioContext.state === 'suspended') audioContext.resume();
    pausedFrames = 0;
    startVisualizer();
});

onMedia('timeupdate', () => {
    // 音が出ているときは、実際の再生位置を手元の位置にする
    if (audioActive() && !audio.seeking) setAnchor(audio.currentTime);
    updateTimeDisplay();
});

onMedia('ended', () => {
    const d = trackDuration();
    if (S.playing && isFinite(d) && logicalPos() >= d - 1) handleEnd();
});

onMedia('error', () => {
    const t = currentTrack();
    if (!t || !audio.getAttribute('src') || loadedUrl !== t.url) return;
    // 効果ありで読み始める前に失敗したら、置き場所の許可がないのかもしれない。効果なしで読み直す
    if (audio === fxAudio && audio.readyState === 0) {
        plainUrls.add(t.url);
        hideCover();
        loadMedia(t.url, true);
        return;
    }
    fileNameEl.classList.add('error');
    fileNameEl.textContent = `再生できない曲です（見つからないか、外部からの再生が許可されていません）: ${displayTitle(t)}`;
});

// 曲の終わり: 全員が同じ規則で次に進む（版は変えず、送らない）
function handleEnd() {
    applyState(advanceOnEnd({ ...S, pos: logicalPos() }), 'load');
}

// ===== 操作（自分の操作を全員に送る） =====
function act(next) {
    if (!next || !iCanControl || !selfId) return;
    applyState(next, 'action');
    receivedState = true;
    // 参加者の一覧は数秒おきにしか更新されないので、ひとりに見えても送る（来たばかりの人に届くように）
    client.broadcast(EV_STATE, packet());
}

playBtn.addEventListener('click', () => {
    if (S.playing) act(actPause(S, selfId, logicalPos()));
    else act(actPlay(S, selfId, logicalPos()));
});
nextBtn.addEventListener('click', () => act(actNext(S, selfId)));
prevBtn.addEventListener('click', () => act(actPrev(S, selfId)));
shuffleBtn.addEventListener('click', () => act(actShuffle(S, selfId, logicalPos())));
repeatBtn.addEventListener('click', () => act(actRepeat(S, selfId, logicalPos())));

speedSlider.addEventListener('input', () => {
    $('speed-val').textContent = parseFloat(speedSlider.value).toFixed(1);
});
// 速度は全員で同じにする。動かしている途中ではなく、指を離したときに送る
speedSlider.addEventListener('change', () => {
    act(actRate(S, selfId, parseFloat(speedSlider.value), logicalPos()));
    render();
});

addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = safeUrl(addUrl.value.trim());
    if (!raw) {
        addUrl.setCustomValidity('https:// で始まる曲の URL を入れてください');
        addUrl.reportValidity();
        return;
    }
    if (isDriveUrl(raw)) {
        addUrl.setCustomValidity(`${DRIVE_UNSUPPORTED}。GitHub Pages など、ほかの置き場所の URL を使ってください`);
        addUrl.reportValidity();
        return;
    }
    // 共有リンクは、音声ファイルそのものの URL に直す
    const url = safeUrl(directMediaUrl(raw));
    if (!url) return;
    const title = addTitle.value.replace(/\s+/g, ' ').trim() || titleFromUrl(url);
    addUrl.setCustomValidity('');
    addUrl.value = '';
    addTitle.value = '';
    updateAddTitle();
    act(actAdd(S, selfId, [{ title, url }]));
});
addUrl.addEventListener('input', () => {
    addUrl.setCustomValidity('');
    updateAddTitle();
});

// 曲名の欄は、URL を入れたときだけ出す
function updateAddTitle() {
    addTitle.classList.toggle('hidden', !addUrl.value.trim());
}

// ===== 自分だけの設定（音量・音響効果・色） =====
volumeSlider.addEventListener('input', () => {
    fxAudio.volume = plainAudio.volume = parseFloat(volumeSlider.value);
});

panSlider.addEventListener('input', () => {
    const val = parseFloat(panSlider.value);
    if (panner) panner.pan.value = val;
    let label = 'Center';
    if (val < 0) label = 'L ' + Math.abs(val * 100).toFixed(0) + '%';
    if (val > 0) label = 'R ' + (val * 100).toFixed(0) + '%';
    $('pan-val').textContent = label;
});

bassSlider.addEventListener('input', () => {
    const val = parseFloat(bassSlider.value);
    if (bassFilter) bassFilter.gain.value = val;
    $('bass-val').textContent = val;
});

themeBtn.addEventListener('click', () => {
    currentThemeIndex = (currentThemeIndex + 1) % themes.length;
    const t = themes[currentThemeIndex];
    themeBtn.style.borderColor = `rgba(${t.r}, ${t.g}, ${t.b}, 0.5)`;
});

function togglePanel(panel, button, open) {
    const show = open ?? panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    button.setAttribute('aria-expanded', String(show));
}
fxToggle.addEventListener('click', () => togglePanel(fxPanel, fxToggle));
queueToggle.addEventListener('click', () => togglePanel(playlistContainer, queueToggle));
// 高さに余裕があれば、最初からキューを開いておく
togglePanel(playlistContainer, queueToggle, window.innerHeight >= 480);

// ===== シークバー =====
function resetTimeDisplay() {
    isSeeking = false;
    pendingSeek = null;
    seekSlider.max = 0;
    seekSlider.value = 0;
    currentTimeEl.textContent = formatTime(0);
    durationEl.textContent = formatTime(0);
}

function updateDuration() {
    const d = trackDuration();
    seekSlider.max = isFinite(d) ? d : 0;
    durationEl.textContent = formatTime(d);
}

function updateTimeDisplay() {
    if (isSeeking) return; // ドラッグ中はつまみを動かさない
    const p = logicalPos();
    seekSlider.value = p;
    currentTimeEl.textContent = formatTime(p);
}

// ドラッグ中は表示だけ更新し、指を離したときに移動する
seekSlider.addEventListener('input', () => {
    isSeeking = true;
    pendingSeek = parseFloat(seekSlider.value);
    currentTimeEl.textContent = formatTime(pendingSeek);
});

function commitSeek() {
    if (!isSeeking) return;
    isSeeking = false;
    if (pendingSeek !== null && isFinite(trackDuration())) act(actSeek(S, selfId, pendingSeek));
    pendingSeek = null;
    updateTimeDisplay();
}
seekSlider.addEventListener('change', commitSeek);
// 元の位置に戻して離すと change が来ないことがあるので、その場合も確定する
document.addEventListener('pointerup', commitSeek);
document.addEventListener('pointercancel', commitSeek);

function formatTime(seconds) {
    if (!isFinite(seconds)) return '0:00';
    const min = Math.floor(seconds / 60);
    const sec = Math.floor(seconds % 60);
    return `${min}:${sec < 10 ? '0' + sec : sec}`;
}

// ===== 画面 =====
function render() {
    const t = currentTrack();
    if (t && !fileNameEl.classList.contains('error')) fileNameEl.textContent = displayTitle(t);
    if (!t) {
        fileNameEl.classList.remove('error');
        fileNameEl.textContent = playlistError || (S.queue.length ? '' : '曲がありません');
    }
    playIcon.classList.toggle('hidden', S.playing);
    pauseIcon.classList.toggle('hidden', !S.playing);
    playBtn.title = S.playing ? '一時停止（全員）' : '再生（全員）';

    repeatBtn.classList.toggle('on', S.repeat !== 'off');
    repeatOneBadge.classList.toggle('hidden', S.repeat !== 'one');
    repeatBtn.title = `リピート: ${REPEAT_LABELS[S.repeat]}`;
    shuffleBtn.classList.toggle('on', S.shuffle);
    shuffleBtn.title = `シャッフル: ${S.shuffle ? 'オン' : 'オフ'}`;
    shuffleBtn.setAttribute('aria-pressed', String(S.shuffle));

    if (!speedSlider.matches(':active')) speedSlider.value = S.rate;
    $('speed-val').textContent = S.rate.toFixed(1);

    document.querySelectorAll('.shared').forEach((el) => { el.disabled = !iCanControl; });
    addForm.classList.toggle('hidden', !iCanControl);
    renderPlaylist();
    renderStatus();
    updateTimeDisplay();
}

function renderPlaylist() {
    playlistEl.replaceChildren();
    playlistEl.classList.toggle('readonly', !iCanControl);
    S.queue.forEach((track, index) => {
        const item = document.createElement('div');
        item.className = 'playlist-item' + (index === S.cur ? ' active' : '');
        // 曲名は textContent で入れる（HTML として解釈させない）
        const label = document.createElement('span');
        label.className = 'label';
        label.dataset.index = String(index);
        label.textContent = `${index + 1}. ${displayTitle(track)}`;
        label.title = track.url;
        item.append(label);
        if (iCanControl) {
            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'remove-btn';
            removeBtn.title = 'キューから削除';
            removeBtn.innerHTML = REMOVE_ICON;
            removeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                act(actRemove(S, selfId, index, logicalPos()));
            });
            item.append(removeBtn);
            item.addEventListener('click', () => act(actSelect(S, selfId, index)));
        }
        playlistEl.appendChild(item);
    });
    if (S.queue.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'キューは空です';
        playlistEl.appendChild(empty);
    }
    queueCountEl.textContent = `キュー（${S.queue.length}曲）`;
    requestTagTitles();
}

// ===== タグの曲名 =====
// 曲名が自動で付けたもの（ファイル名）なら、曲に埋め込まれた曲名を表示する。
// 共有の状態は変えず、表示だけを差し替える（全員が同じファイルを読むので、同じ曲名になる）
const tagTitles = new Map();       // url → 曲名
const titleRequested = new Set();  // 読みに行った url
const titleWaiting = [];
let titleActive = 0;
const TITLE_PARALLEL = 2;

function displayTitle(track) {
    return (isAutoTitle(track) && tagTitles.get(track.url)) || track.title;
}

function requestTagTitles() {
    for (const t of S.queue) {
        if (titleRequested.has(t.url) || !isAutoTitle(t) || isDriveUrl(t.url) || plainUrls.has(t.url)) continue;
        titleRequested.add(t.url);
        titleWaiting.push(t.url);
    }
    while (titleActive < TITLE_PARALLEL && titleWaiting.length) {
        const url = titleWaiting.shift();
        titleActive++;
        titleFor(url).then((title) => {
            if (title) {
                tagTitles.set(url, title);
                updateTitles();
            }
        }).finally(() => {
            titleActive--;
            requestTagTitles();
        });
    }
}

// キューを作り直さずに、曲名の文字だけを書き換える（作り直すと、押している途中のクリックが消える）
function updateTitles() {
    playlistEl.querySelectorAll('.label').forEach((label) => {
        const index = Number(label.dataset.index);
        const t = S.queue[index];
        if (t) label.textContent = `${index + 1}. ${displayTitle(t)}`;
    });
    const t = currentTrack();
    if (t && !fileNameEl.classList.contains('error')) fileNameEl.textContent = displayTitle(t);
}

function renderStatus() {
    if (!inOvice) {
        statusEl.textContent = 'ひとりで再生（oVice の外）';
        roleEl.textContent = '';
        return;
    }
    if (!me) {
        statusEl.textContent = '接続中…';
        roleEl.textContent = '';
        return;
    }
    statusEl.textContent = `近くに ${peers + 1} 人`;
    roleEl.classList.toggle('can', iCanControl);
    if (iCanControl) roleEl.textContent = '操作できます';
    else if (me.isVisitor) roleEl.textContent = 'ゲストは聞くだけ';
    else if (me.objectType === 'dynamic' || client.participants.some(p => p.isHost)) roleEl.textContent = '操作は持ち主だけ';
    else roleEl.textContent = 'つながると操作できます';
}

// ===== oVice との同期 =====
let participantsKey = '';

function onParticipants({ self, participants }) {
    if (!self) return;
    const first = selfId === null;
    me = self;
    selfId = self.id;
    objectId = self.objectId || '';
    const list = participants.length ? participants : [self];
    peers = list.filter(p => p.id !== self.id).length;
    leaderId = pickLeader(list);
    isLeader = leaderId === selfId;
    iCanControl = canControl(self, participants);
    // 一覧は数秒おきに届く。表示が変わるときだけ描き直す（キューの作り直しでクリックを取りこぼさないように）
    const key = [peers, iCanControl, self.status, self.isVisitor, self.isHost, self.objectType].join('|');
    if (key !== participantsKey) {
        participantsKey = key;
        render();
    }
    if (first) startHello();
}

function startHello() {
    let tries = 0;
    const send = () => {
        if (receivedState || tries >= HELLO_TRIES) return;
        tries++;
        if (peers > 0) client.broadcast(EV_HELLO, { from: selfId, obj: objectId });
        setTimeout(send, HELLO_RETRY_MS);
    };
    send();
}

function onMessage(event, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (typeof msg.from !== 'string' || !selfId || msg.from === selfId) return;
    // 個別送信（emit）は、その人が開いているほかのプラグインにも届く。別のオブジェクトの分は無視する
    if (objectId && msg.obj !== objectId) return;
    // 一覧にまだいない人からのメッセージなら、一覧を取り直す（まとめ役の判断を早く正しくする）
    if (!client.participants.some(p => p.id === msg.from)) client.requestParticipants();

    if (event === EV_HELLO) {
        // あとから来た人に、いまの状態を送る（まとめ役が答える。来た人がまとめ役なら全員が答える）。
        // まだ誰も操作していなければ、来た人も自分でプレイリストを読むので送らない
        if (S.v > 0 && (isLeader || msg.from === leaderId)) client.emit(msg.from, EV_STATE, packet());
        return;
    }
    if (event !== EV_STATE && event !== EV_BEAT) return;
    const s = sanitizeState(msg.s);
    if (!s) return;
    // まだ誰も操作していない状態（v = 0）は、各自がプレイリストから作るので受け取らない。
    // 送り主のプレイリストが読み込み前だと空のこともあり、受け取ると上書きしてしまう
    if (s.v === 0 && S.v === 0) return;
    if (s.v > 0) receivedState = true;
    if (isNewer(s, S)) {
        applyState(s, 'action');
        return;
    }
    if (sameVersion(s, S)) {
        // 同じ版: まとめ役の再生位置や曲の進み具合に合わせる
        const drift = Math.abs(s.pos - logicalPos());
        if (!sameContent(s, S) || drift > (s.playing ? DRIFT_BEAT : 0.5)) applyState(s, 'beat');
        return;
    }
    // 古い版の定期連絡: まとめ役が何かを取りこぼしているので、こちらの状態を送り返す
    if (event === EV_BEAT) client.emit(msg.from, EV_STATE, packet(), { optional: true });
}

// ===== 定期処理 =====
setInterval(() => {
    // 音が出ていない人は、時間で曲の終わりを判断する（音が出ている人は ended で判断）
    if (S.playing && !audioActive()) {
        const d = trackDuration();
        if (isFinite(d) && logicalPos() >= d - 0.05) handleEnd();
    }
    if (!audioActive()) updateTimeDisplay();
    // まとめ役の定期連絡
    if (isLeader && peers > 0 && selfId) {
        const now = Date.now();
        if (now - lastBeat >= (S.playing ? BEAT_PLAYING_MS : BEAT_PAUSED_MS)) {
            lastBeat = now;
            client.broadcast(EV_BEAT, packet(), { optional: true });
        }
    }
}, 500);

// ===== プレイリスト =====
async function loadPlaylist() {
    try {
        const res = await fetch(PLAYLIST_URL, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const tracks = parsePlaylist(await res.json(), PLAYLIST_URL);
        if (receivedState || S.v > 0) return; // すでにほかの人の状態に合わせている
        applyState(stateFromPlaylist(tracks), 'load');
    } catch (err) {
        console.warn('プレイリストを読み込めませんでした:', err);
        playlistError = 'プレイリスト（music/playlist.json）を読み込めませんでした';
        render();
    }
}

// ===== ビジュアライザー =====
let animationId = null;
let pausedFrames = 0;
let canvasW = 0;
let canvasH = 0;

// 高解像度の画面でもぼやけないよう、表示サイズ × devicePixelRatio で描く
function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    canvasW = canvas.clientWidth;
    canvasH = canvas.clientHeight;
    canvas.width = Math.round(canvasW * dpr);
    canvas.height = Math.round(canvasH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
new ResizeObserver(resizeCanvas).observe(canvas);
window.addEventListener('resize', resizeCanvas);

function startVisualizer() {
    if (!analyser || animationId !== null) return;
    animationId = requestAnimationFrame(renderFrame);
}

function renderFrame() {
    analyser.getByteFrequencyData(freqData);
    ctx.clearRect(0, 0, canvasW, canvasH);
    const bufferLength = freqData.length;
    const barWidth = (canvasW / bufferLength) * 2.2;
    const theme = themes[currentThemeIndex];
    let x = 0;
    let hasSignal = false;
    for (let i = 0; i < bufferLength && x < canvasW; i++) {
        if (freqData[i] > 0) hasSignal = true;
        const barHeight = (freqData[i] / 255) * canvasH;
        // 半透明にして、後ろのカバー画像が透けて見えるようにする
        ctx.fillStyle = `rgba(${theme.r + i},${theme.g},${theme.b + i},${BAR_ALPHA})`;
        ctx.fillRect(x, canvasH - barHeight, barWidth - 1, barHeight);
        x += barWidth;
    }
    // 一時停止中は、棒が下がりきったら（長くても約2秒で）描画を止める（効果なしの曲の間も同じ）
    if (fxAudio.paused && (!hasSignal || ++pausedFrames > 120)) {
        ctx.clearRect(0, 0, canvasW, canvasH);
        animationId = null;
        return;
    }
    animationId = requestAnimationFrame(renderFrame);
}

// ===== カバー画像 =====
let coverRequest = 0;
let shownCoverUrl = null;

async function showCover(track) {
    const request = ++coverRequest;
    coverBg.classList.remove('show');
    const url = await coverFor(track.url);
    if (request !== coverRequest || !url) return;
    if (url === shownCoverUrl) { // 同じ画像なら読み込み直さない
        coverBg.classList.add('show');
        return;
    }
    const img = new Image();
    img.onload = () => {
        if (request !== coverRequest) return;
        shownCoverUrl = url;
        coverBg.style.backgroundImage = `url("${url}")`;
        coverBg.classList.add('show');
    };
    img.src = url;
}

function hideCover() {
    coverRequest++;
    coverBg.classList.remove('show');
}

// ===== 開始 =====
render();
loadPlaylist();
