// 全員で共有する再生状態と、その変え方（DOM を使わない純粋な関数だけ）
//
// 状態 S:
//   v, by    … 版（操作するたびに v を 1 増やす。同じ v どうしは by（操作した人の id）の大きい方を新しいとみなす）
//   queue    … [{ title, url }] 再生キュー
//   order    … 再生順（queue のインデックスの並び）
//   cur      … いまの曲（queue のインデックス。曲がなければ -1）
//   playing  … 再生中か
//   pos      … 再生位置（秒）。送った瞬間の位置
//   rate     … 再生速度（0.5〜2）
//   shuffle, repeat ('off' | 'all' | 'one'), seed（シャッフルを全員で同じに混ぜ直すための種）
//
// 曲の終わりで次に進むのは、各自が同じ規則で計算する（版は変えない）。
// こうすると、曲の切り替わりのたびにメッセージを送らなくても全員が同じ曲に進む。

export const REPEAT_MODES = ['off', 'all', 'one'];
export const MAX_QUEUE = 300;
export const MIN_RATE = 0.5;
export const MAX_RATE = 2;

export function emptyState() {
    return {
        v: 0, by: '',
        queue: [], order: [], cur: -1,
        playing: false, pos: 0, rate: 1,
        shuffle: false, repeat: 'all', seed: 1,
    };
}

// a が b より新しい版か
export function isNewer(a, b) {
    return a.v > b.v || (a.v === b.v && a.by > b.by);
}

export function sameVersion(a, b) {
    return a.v === b.v && a.by === b.by;
}

// ===== 決まった種から同じ並びを作るシャッフル =====
function mulberry32(seed) {
    let t = seed >>> 0;
    return () => {
        t = (t + 0x6d2b79f5) >>> 0;
        let x = t;
        x = Math.imul(x ^ (x >>> 15), x | 1);
        x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
        return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
}

export function nextSeed(seed) {
    return (Math.imul(seed >>> 0, 1664525) + 1013904223) >>> 0;
}

export function randomSeed() {
    return (Math.random() * 4294967296) >>> 0;
}

export function seededShuffle(list, seed) {
    const a = list.slice();
    const rand = mulberry32(seed);
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// 再生順を作り直す（シャッフル中は first を先頭に置き、残りを混ぜる）
export function buildOrder(n, shuffle, seed, first = -1) {
    const all = Array.from({ length: n }, (_, i) => i);
    if (!shuffle) return all;
    if (first < 0 || first >= n) return seededShuffle(all, seed);
    return [first, ...seededShuffle(all.filter(i => i !== first), seed)];
}

function stepIndex(s, dir) {
    const n = s.order.length;
    if (n === 0) return -1;
    const p = s.order.indexOf(s.cur);
    if (p === -1) return s.order[0];
    return s.order[(p + dir + n) % n];
}

function isLastInOrder(s) {
    return s.order.indexOf(s.cur) === s.order.length - 1;
}

// ===== 曲の終わり（全員が同じ規則で進む。版は変えない） =====
export function advanceOnEnd(s) {
    const n = s.queue.length;
    if (n === 0 || s.cur < 0) return { ...s, playing: false, pos: 0 };
    if (s.repeat === 'one') return { ...s, pos: 0 };
    if (isLastInOrder(s)) {
        if (s.repeat === 'off') {
            // 最後の曲で止め、先頭の曲を再生待ちにする
            if (s.shuffle) {
                const seed = nextSeed(s.seed);
                const order = buildOrder(n, true, seed);
                return { ...s, seed, order, cur: order[0], playing: false, pos: 0 };
            }
            return { ...s, cur: s.order[0], playing: false, pos: 0 };
        }
        if (s.shuffle && n > 1) {
            // 一巡したら混ぜ直す（いまの曲は先頭に置き、次は 2 番目から）
            const seed = nextSeed(s.seed);
            const order = buildOrder(n, true, seed, s.cur);
            return { ...s, seed, order, cur: order[1], playing: true, pos: 0 };
        }
        return { ...s, cur: s.order[0], playing: true, pos: 0 };
    }
    return { ...s, cur: stepIndex(s, 1), playing: true, pos: 0 };
}

// ===== 操作（新しい版を作る） =====
// pos にはその人の手元での、いまの再生位置を渡す
function bump(s, by, changes) {
    return { ...s, ...changes, v: s.v + 1, by };
}

export function actPlay(s, by, pos) {
    if (s.queue.length === 0) return null;
    if (s.cur < 0) return bump(s, by, { cur: s.order[0], playing: true, pos: 0 });
    return bump(s, by, { playing: true, pos });
}

export function actPause(s, by, pos) {
    if (s.cur < 0) return null;
    return bump(s, by, { playing: false, pos });
}

export function actSeek(s, by, pos) {
    if (s.cur < 0) return null;
    return bump(s, by, { pos: Math.max(0, pos) });
}

export function actSelect(s, by, index) {
    if (index < 0 || index >= s.queue.length) return null;
    return bump(s, by, { cur: index, playing: true, pos: 0 });
}

export function actNext(s, by) {
    const n = s.queue.length;
    if (n === 0) return null;
    if (s.shuffle && isLastInOrder(s) && n > 1) {
        const seed = randomSeed();
        const order = buildOrder(n, true, seed, s.cur);
        return bump(s, by, { seed, order, cur: order[1], playing: true, pos: 0 });
    }
    return bump(s, by, { cur: stepIndex(s, 1), playing: true, pos: 0 });
}

export function actPrev(s, by) {
    if (s.queue.length === 0) return null;
    return bump(s, by, { cur: stepIndex(s, -1), playing: true, pos: 0 });
}

export function actAdd(s, by, tracks, rand = Math.random) {
    const room = MAX_QUEUE - s.queue.length;
    const added = tracks.slice(0, Math.max(0, room));
    if (added.length === 0) return null;
    const queue = [...s.queue, ...added];
    const order = s.order.slice();
    const firstNew = s.queue.length;
    if (!s.shuffle) {
        for (let i = firstNew; i < queue.length; i++) order.push(i);
    } else {
        // シャッフル中は、いまの曲より後のどこかに入れる
        const p = order.indexOf(s.cur);
        for (let i = firstNew; i < queue.length; i++) {
            const at = p + 1 + Math.floor(rand() * (order.length - p));
            order.splice(at, 0, i);
        }
    }
    const changes = { queue, order };
    if (s.cur < 0) Object.assign(changes, { cur: order[0], playing: false, pos: 0 });
    return bump(s, by, changes);
}

export function actRemove(s, by, index, pos) {
    if (index < 0 || index >= s.queue.length) return null;
    const removingCurrent = index === s.cur;
    let next = removingCurrent ? stepIndex(s, 1) : -1;
    const queue = s.queue.filter((_, i) => i !== index);
    const order = s.order.filter(i => i !== index).map(i => (i > index ? i - 1 : i));
    if (next > index) next--;
    if (removingCurrent) {
        if (queue.length === 0) return bump(s, by, { queue, order, cur: -1, playing: false, pos: 0 });
        return bump(s, by, { queue, order, cur: next, pos: 0 });
    }
    const cur = s.cur > index ? s.cur - 1 : s.cur;
    return bump(s, by, { queue, order, cur, pos });
}

export function actShuffle(s, by, pos) {
    const shuffle = !s.shuffle;
    const seed = randomSeed();
    return bump(s, by, { shuffle, seed, order: buildOrder(s.queue.length, shuffle, seed, s.cur), pos });
}

export function actRepeat(s, by, pos) {
    const repeat = REPEAT_MODES[(REPEAT_MODES.indexOf(s.repeat) + 1) % REPEAT_MODES.length];
    return bump(s, by, { repeat, pos });
}

export function actRate(s, by, rate, pos) {
    const r = clampRate(rate);
    if (r === s.rate) return null;
    return bump(s, by, { rate: r, pos });
}

function clampRate(r) {
    return Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(r * 10) / 10));
}

// ===== 受け取った状態の検査 =====
// ほかの人から届いた値はそのまま信用せず、形を確かめてから使う
export function safeUrl(value, base) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return null;
    try {
        const u = base ? new URL(value, base) : new URL(value);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch (e) {
        return null;
    }
}

// ===== クラウドストレージの共有リンク =====
// Google ドライブは、ほかのサイトのページからの再生を断る（403 を返す）ので使えない。
// 貼られたら、読み込まずに理由を伝える
const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com']);

export function isDriveUrl(url) {
    try {
        return DRIVE_HOSTS.has(new URL(url).hostname);
    } catch (e) {
        return false;
    }
}

export const DRIVE_UNSUPPORTED = 'Google ドライブの曲は再生できません（ドライブが、ほかのサイトからの再生を許可していないため）';

// 共有リンクを、音声ファイルそのものの URL に直す。対象外のリンクはそのまま返す
export function directMediaUrl(url) {
    let u;
    try {
        u = new URL(url);
    } catch (e) {
        return url;
    }
    // Dropbox: https://www.dropbox.com/scl/fi/…/曲.mp3?rlkey=…&dl=0 → dl.dropboxusercontent.com
    if ((u.hostname === 'www.dropbox.com' || u.hostname === 'dropbox.com') && /^\/(?:s|scl\/fi)\//.test(u.pathname)) {
        u.hostname = 'dl.dropboxusercontent.com';
        u.searchParams.delete('dl');
        u.searchParams.delete('raw');
        return u.href;
    }
    return url;
}

export function titleFromUrl(url) {
    if (isDriveUrl(url)) return 'Google ドライブの曲';
    try {
        const path = new URL(url).pathname;
        const last = path.split('/').filter(Boolean).pop() || url;
        return decodeURIComponent(last);
    } catch (e) {
        return url;
    }
}

// 曲名が、URL のファイル名から自動で付けたものか（そうなら、タグの曲名を代わりに表示する）
const normSpace = (s) => s.replace(/\s+/g, ' ').trim();
export function isAutoTitle(track) {
    return normSpace(track.title) === normSpace(titleFromUrl(track.url).slice(0, 200));
}

function cleanTitle(t, url) {
    const s = typeof t === 'string' ? t.replace(/\s+/g, ' ').trim() : '';
    return (s || titleFromUrl(url)).slice(0, 200);
}

export function sanitizeTrack(t) {
    if (!t || typeof t !== 'object') return null;
    const url = safeUrl(t.url);
    if (!url) return null;
    return { title: cleanTitle(t.title, url), url };
}

const isInt = (x) => Number.isInteger(x);

export function sanitizeState(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (!isInt(raw.v) || raw.v < 0 || typeof raw.by !== 'string' || raw.by.length > 256) return null;
    if (!Array.isArray(raw.queue) || raw.queue.length > MAX_QUEUE) return null;
    const queue = raw.queue.map(sanitizeTrack);
    if (queue.some(t => !t)) return null;
    const n = queue.length;
    let order = Array.isArray(raw.order) ? raw.order : [];
    const valid = order.length === n && order.every(i => isInt(i) && i >= 0 && i < n) && new Set(order).size === n;
    if (!valid) order = Array.from({ length: n }, (_, i) => i);
    const cur = isInt(raw.cur) && raw.cur >= -1 && raw.cur < n ? raw.cur : (n > 0 ? order[0] : -1);
    const pos = typeof raw.pos === 'number' && isFinite(raw.pos) && raw.pos >= 0 ? raw.pos : 0;
    const rate = typeof raw.rate === 'number' && isFinite(raw.rate) ? clampRate(raw.rate) : 1;
    return {
        v: raw.v,
        by: raw.by,
        queue,
        order: order.slice(),
        cur,
        playing: raw.playing === true && cur >= 0,
        pos,
        rate,
        shuffle: raw.shuffle === true,
        repeat: REPEAT_MODES.includes(raw.repeat) ? raw.repeat : 'all',
        seed: isInt(raw.seed) && raw.seed >= 0 ? raw.seed >>> 0 : 1,
    };
}

// 再生位置以外が同じか（同じ版の定期連絡で、直すべき違いがあるかを見る）
export function sameContent(a, b) {
    return a.cur === b.cur && a.playing === b.playing && a.rate === b.rate &&
        a.shuffle === b.shuffle && a.repeat === b.repeat && a.seed === b.seed &&
        a.order.length === b.order.length && a.order.every((x, i) => x === b.order[i]) &&
        a.queue.length === b.queue.length && a.queue.every((t, i) => t.url === b.queue[i].url && t.title === b.queue[i].title);
}

// ===== プレイリスト（music/playlist.json） =====
// 形式: { "tracks": [ "file.mp3", { "file": "x.mp3", "title": "曲名" }, { "url": "https://...", "title": "..." } ] }
// または配列だけ。file は playlist.json からの相対パス。
// url には Dropbox の共有リンクもそのまま書ける（直接の URL に直す）
export function parsePlaylist(json, baseUrl) {
    const list = Array.isArray(json) ? json : (json && Array.isArray(json.tracks) ? json.tracks : []);
    const tracks = [];
    for (const item of list) {
        if (tracks.length >= MAX_QUEUE) break;
        let src, title;
        if (typeof item === 'string') src = item;
        else if (item && typeof item === 'object') {
            src = typeof item.url === 'string' ? item.url : item.file;
            title = item.title;
        }
        const found = safeUrl(src, baseUrl);
        const url = found && safeUrl(directMediaUrl(found));
        if (url) tracks.push({ title: cleanTitle(title, url), url });
    }
    return tracks;
}

export function stateFromPlaylist(tracks) {
    const s = emptyState();
    s.queue = tracks.slice(0, MAX_QUEUE);
    s.order = buildOrder(s.queue.length, false, s.seed);
    s.cur = s.queue.length > 0 ? 0 : -1;
    return s;
}

// ===== 参加者 =====
// まとめ役（定期連絡と、あとから来た人への状態送り）: 動的オブジェクトなら持ち主、そうでなければ id が最小の人
export function pickLeader(participants) {
    if (!participants.length) return null;
    const host = participants.find(p => p.isHost);
    if (host) return host.id;
    return participants.map(p => p.id).sort()[0];
}

// 操作できる人: ゲストは不可。動的オブジェクトは持ち主だけ、静的オブジェクトはつながっている（joined）人
export function canControl(self, participants) {
    if (!self || self.isVisitor) return false;
    const dynamic = self.objectType === 'dynamic' || participants.some(p => p.isHost);
    if (dynamic) return self.isHost === true;
    return self.status === 'joined';
}
