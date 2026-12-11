// 曲に埋め込まれたカバー画像（アルバムアート）と曲名を読み取る
//
// 曲はネット上にあるので、ファイル全体ではなく必要な部分だけを Range リクエストで取り寄せる。
// サーバーが Range に対応していなければ、ファイル全体を一度だけ受け取って読む。
// 解析部分は audio_visual_player の index.html と同じ。

const CHUNK = 64 * 1024;               // 一度に取り寄せる最小の量
const MAX_FETCH = 32 * 1024 * 1024;    // カバー画像のために受け取る量の上限
const MAX_TITLE_FETCH = 8 * 1024 * 1024; // 曲名のために受け取る量の上限

class RemoteSource {
    constructor(url, maxFetch = MAX_FETCH) {
        this.url = url;
        this.maxFetch = maxFetch;
        this.size = Infinity;   // 最初の応答で分かる
        this.chunks = [];       // [{ start, bytes }]
        this.full = null;
        this.fetched = 0;
    }

    async read(start, end) {
        if (this.full) return this.full.subarray(start, Math.min(end, this.full.length));
        end = Math.min(end, this.size);
        if (end <= start) return new Uint8Array(0);
        for (const c of this.chunks) {
            if (c.start <= start && c.start + c.bytes.length >= end) {
                return c.bytes.subarray(start - c.start, end - c.start);
            }
        }
        const last = Math.min(Math.max(end, start + CHUNK), this.size) - 1;
        if (this.fetched + (last - start + 1) > this.maxFetch) throw new Error('読み取る量が多すぎます');
        const res = await fetch(this.url, { headers: { Range: `bytes=${start}-${last}` } });
        if (res.status === 206) {
            const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/.exec(res.headers.get('Content-Range') || '');
            if (m && m[3] !== '*') this.size = Number(m[3]);
            const chunkStart = m ? Number(m[1]) : start;
            const bytes = new Uint8Array(await res.arrayBuffer());
            this.fetched += bytes.length;
            this.chunks.push({ start: chunkStart, bytes });
            const from = start - chunkStart;
            if (from < 0) throw new Error('想定と違う範囲が返りました');
            return bytes.subarray(from, Math.min(end, this.size) - chunkStart);
        }
        if (res.status === 416) { // 範囲がファイルの外
            this.size = Math.min(this.size, start);
            return new Uint8Array(0);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // Range を無視して全体が返ってきた
        const length = Number(res.headers.get('Content-Length'));
        if (!(length <= this.maxFetch)) {
            res.body?.cancel();
            throw new Error('ファイルが大きすぎます');
        }
        this.full = new Uint8Array(await res.arrayBuffer());
        this.size = this.full.length;
        return this.full.subarray(start, Math.min(end, this.size));
    }
}

const coverCache = new Map(); // url → Promise<画像の Object URL | null>

export function coverFor(url) {
    if (!coverCache.has(url)) {
        const p = extractCover(new RemoteSource(url))
            .then((blob) => (blob ? URL.createObjectURL(blob) : null))
            .catch((err) => {
                console.warn('カバー画像を読み取れませんでした:', url, err);
                return null;
            });
        coverCache.set(url, p);
    }
    return coverCache.get(url);
}

const titleCache = new Map(); // url → Promise<曲名 | null>

// タグの曲名（ID3 の TIT2、FLAC・Ogg の TITLE、MP4 の ©nam）。カバー画像は読まない
export function titleFor(url) {
    if (!titleCache.has(url)) {
        const p = extractTitle(new RemoteSource(url, MAX_TITLE_FETCH)).catch((err) => {
            console.warn('曲名を読み取れませんでした:', url, err);
            return null;
        });
        titleCache.set(url, p);
    }
    return titleCache.get(url);
}

// 対応: MP3 などの ID3v2 (v2.2〜2.4)、FLAC、MP4/M4A、Ogg (Vorbis / Opus)、WAV・AIFF の ID3 チャンク
// 「表紙 (Front cover)」の画像があればそれを、なければ最初の画像を使う
// 引数名は blob のままだが、中身は RemoteSource（size と read(start, end) を持つ）
async function readBytes(blob, start, length) {
    const end = Math.min(blob.size, start + length);
    if (start < 0 || end <= start) return new Uint8Array(0);
    return blob.read(start, end);
}

const latin1 = (b) => String.fromCharCode.apply(null, b);
const ascii = (b, o, n) => latin1(b.subarray(o, o + n));
const u24be = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
const u32be = (b, o) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
const u32le = (b, o) => b[o + 3] * 0x1000000 + ((b[o + 2] << 16) | (b[o + 1] << 8) | b[o]);
const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

// 表紙 (picture type 3) を優先する
const betterPicture = (best, pic) => (pic && (!best || (pic.type === 3 && best.type !== 3)) ? pic : best);

async function extractCover(file) {
    const head = await readBytes(file, 0, 12);
    if (head.length < 12) return null;
    const magic = ascii(head, 0, 4);
    if (magic.startsWith('ID3')) {
        const tag = await readId3At(file, 0);
        if (tag.picture) return tag.picture;
        // ID3 タグの後ろに FLAC が続くファイル
        const next = await readBytes(file, tag.end, 4);
        if (next.length === 4 && ascii(next, 0, 4) === 'fLaC') return readFlacPicture(file, tag.end + 4);
        return null;
    }
    if (magic === 'fLaC') return readFlacPicture(file, 4);
    if (ascii(head, 4, 4) === 'ftyp') return readMp4Cover(file);
    if (magic === 'OggS') return readOggCover(file);
    if (magic === 'RIFF' && ascii(head, 8, 4) === 'WAVE') return readChunkId3(file, false);
    if (magic === 'FORM' && /^AIF[FC]$/.test(ascii(head, 8, 4))) return readChunkId3(file, true);
    return null;
}

function sniffImageType(b, i) {
    if (b[i] === 0xff && b[i + 1] === 0xd8 && b[i + 2] === 0xff) return 'image/jpeg';
    if (b[i] === 0x89 && b[i + 1] === 0x50 && b[i + 2] === 0x4e && b[i + 3] === 0x47) return 'image/png';
    if (ascii(b, i, 4) === 'GIF8') return 'image/gif';
    if (ascii(b, i, 4) === 'RIFF' && ascii(b, i + 8, 4) === 'WEBP') return 'image/webp';
    if (i === 0 && ascii(b, 0, 2) === 'BM') return 'image/bmp';
    return null;
}

// 画像データの頭に余分なバイトが付いているファイルもあるので、先頭付近で画像の開始を探す
function imageBlob(bytes, declaredType) {
    for (let i = 0; i < Math.min(16, bytes.length - 4); i++) {
        const type = sniffImageType(bytes, i);
        if (type) return new Blob([bytes.subarray(i)], { type });
    }
    const type = declaredType && declaredType.startsWith('image/') ? declaredType : 'image/jpeg';
    return new Blob([bytes], { type });
}

// --- ID3v2 ---
async function readId3At(blob, offset) {
    const h = await readBytes(blob, offset, 10);
    if (h.length < 10 || ascii(h, 0, 3) !== 'ID3') return { picture: null, end: offset };
    const ver = h[3], flags = h[5];
    const size = syncsafe(h, 6);
    const end = offset + 10 + size + (ver === 4 && (flags & 0x10) ? 10 : 0);
    if (ver < 2 || ver > 4 || (ver === 2 && (flags & 0x40))) return { picture: null, end };
    let body = await readBytes(blob, offset + 10, size);
    if (ver < 4 && (flags & 0x80)) body = removeUnsync(body);
    let pos = 0;
    if (ver >= 3 && (flags & 0x40)) pos = ver === 3 ? 4 + u32be(body, 0) : syncsafe(body, 0);

    const idLen = ver === 2 ? 3 : 4, hdrLen = ver === 2 ? 6 : 10;
    let best = null;
    while (pos + hdrLen <= body.length) {
        const id = ascii(body, pos, idLen);
        if (!/^[A-Z0-9]+$/.test(id)) break; // パディング
        let frameSize;
        if (ver === 2) frameSize = u24be(body, pos + 3);
        else if (ver === 3) frameSize = u32be(body, pos + 4);
        else frameSize = id3v24FrameSize(body, pos);
        const frameFlags = ver === 2 ? 0 : body[pos + 9];
        const start = pos + hdrLen;
        pos = start + frameSize;
        if (pos > body.length) break;
        if (id !== 'PIC' && id !== 'APIC') continue;
        const data = await decodeId3FrameData(body.subarray(start, pos), ver, frameFlags, flags);
        best = betterPicture(best, data && parseId3Picture(data, ver));
        if (best && best.type === 3) break;
    }
    return { picture: best ? best.blob : null, end };
}

// v2.4 のフレームサイズは syncsafe だが、普通の整数で書くソフトもあるので次のフレームの位置で見分ける
function id3v24FrameSize(body, pos) {
    const safe = syncsafe(body, pos + 4), plain = u32be(body, pos + 4);
    if (safe === plain) return safe;
    const looksValid = (p) => p === body.length ||
        (p + 10 <= body.length && /^[A-Z0-9]{4}$/.test(ascii(body, p, 4))) ||
        (p < body.length && body.subarray(p).every((x) => x === 0)); // 残りがパディング
    if (!looksValid(pos + 10 + safe) && looksValid(pos + 10 + plain)) return plain;
    return safe;
}

function removeUnsync(b) {
    const out = new Uint8Array(b.length);
    let j = 0;
    for (let i = 0; i < b.length; i++) {
        out[j++] = b[i];
        if (b[i] === 0xff && b[i + 1] === 0x00) i++;
    }
    return out.subarray(0, j);
}

async function decodeId3FrameData(d, ver, f, tagFlags) {
    if (ver === 3) {
        const compressed = f & 0x80;
        if (f & 0x40) return null; // 暗号化
        let p = compressed ? 4 : 0;
        if (f & 0x20) p += 1;
        d = d.subarray(p);
        return compressed ? inflate(d) : d;
    }
    if (ver === 4) {
        if (f & 0x04) return null; // 暗号化
        let p = 0;
        if (f & 0x40) p += 1;
        if (f & 0x01) p += 4;
        d = d.subarray(p);
        if ((f & 0x02) || (tagFlags & 0x80)) d = removeUnsync(d);
        return (f & 0x08) ? inflate(d) : d;
    }
    return d;
}

async function inflate(d) {
    if (typeof DecompressionStream === 'undefined') return null;
    try {
        const stream = new Blob([d]).stream().pipeThrough(new DecompressionStream('deflate'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) {
        return null;
    }
}

function parseId3Picture(d, ver) {
    if (d.length < 5) return null;
    const encoding = d[0];
    let p, mime;
    if (ver === 2) {
        mime = ascii(d, 1, 3).toUpperCase() === 'PNG' ? 'image/png' : 'image/jpeg';
        p = 4;
    } else {
        const z = d.indexOf(0, 1);
        if (z < 0) return null;
        mime = latin1(d.subarray(1, z)).toLowerCase();
        p = z + 1;
    }
    if (mime === '-->') return null; // 画像ではなくリンク
    const type = d[p++];
    // 説明文を読み飛ばす（UTF-16 は 0x00 0x00 で終わる）
    if (encoding === 1 || encoding === 2) {
        while (p + 1 < d.length && !(d[p] === 0 && d[p + 1] === 0)) p += 2;
        p += 2;
    } else {
        const z = d.indexOf(0, p);
        if (z < 0) return null;
        p = z + 1;
    }
    if (p >= d.length) return null;
    return { type, blob: imageBlob(d.subarray(p), mime) };
}

// --- FLAC ---
async function readFlacPicture(blob, pos) {
    let best = null;
    for (let n = 0; n < 256; n++) {
        const h = await readBytes(blob, pos, 4);
        if (h.length < 4) break;
        const isLast = h[0] & 0x80, type = h[0] & 0x7f, len = u24be(h, 1);
        if (type === 6) {
            best = betterPicture(best, parseFlacPictureBlock(await readBytes(blob, pos + 4, len)));
        } else if (type === 4) {
            for (const pic of picturesFromVorbisComment(await readBytes(blob, pos + 4, len), 0)) best = betterPicture(best, pic);
        }
        if (isLast || (best && best.type === 3)) break;
        pos += 4 + len;
    }
    return best ? best.blob : null;
}

// FLAC の PICTURE ブロック（Ogg の METADATA_BLOCK_PICTURE も同じ形式）
function parseFlacPictureBlock(b) {
    let p = 0;
    const need = (n) => p + n <= b.length;
    if (!need(8)) return null;
    const type = u32be(b, p); p += 4;
    const mimeLen = u32be(b, p); p += 4;
    if (!need(mimeLen + 4)) return null;
    const mime = latin1(b.subarray(p, p + Math.min(mimeLen, 64))).toLowerCase(); p += mimeLen;
    const descLen = u32be(b, p); p += 4;
    if (!need(descLen + 20)) return null;
    p += descLen + 16; // 説明文、幅、高さ、色深度、色数
    const dataLen = u32be(b, p); p += 4;
    if (!need(dataLen) || dataLen === 0) return null;
    return { type, blob: imageBlob(b.subarray(p, p + dataLen), mime) };
}

// Vorbis コメント（p はベンダー文字列の長さの位置）
function picturesFromVorbisComment(b, p) {
    const pics = [];
    if (p + 4 > b.length) return pics;
    p += 4 + u32le(b, p);
    if (p + 4 > b.length) return pics;
    const count = u32le(b, p); p += 4;
    for (let i = 0; i < count && p + 4 <= b.length; i++) {
        const len = u32le(b, p); p += 4;
        const c = b.subarray(p, p + len); p += len;
        const eq = c.indexOf(0x3d); // '='
        if (eq < 1 || eq > 64) continue;
        const key = latin1(c.subarray(0, eq)).toUpperCase();
        if (key === 'METADATA_BLOCK_PICTURE') {
            const raw = base64ToBytes(c.subarray(eq + 1));
            const pic = raw && parseFlacPictureBlock(raw);
            if (pic) pics.push(pic);
        } else if (key === 'COVERART') { // 古い形式
            const raw = base64ToBytes(c.subarray(eq + 1));
            if (raw && raw.length) pics.push({ type: 0, blob: imageBlob(raw, null) });
        }
    }
    return pics;
}

function base64ToBytes(b) {
    try {
        let s = '';
        for (let i = 0; i < b.length; i += 0x8000) s += latin1(b.subarray(i, i + 0x8000));
        const bin = atob(s.replace(/[^A-Za-z0-9+/=]/g, ''));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    } catch (e) {
        return null;
    }
}

// --- MP4 / M4A ---
function* mp4Boxes(b, start, end) {
    let p = start;
    while (p + 8 <= end) {
        let size = u32be(b, p), hdr = 8;
        const type = ascii(b, p + 4, 4);
        if (size === 1) {
            if (p + 16 > end) return;
            size = u32be(b, p + 8) * 0x100000000 + u32be(b, p + 12);
            hdr = 16;
        } else if (size === 0) {
            size = end - p;
        }
        if (size < hdr || p + size > end) return;
        yield { type, start: p + hdr, end: p + size };
        p += size;
    }
}

function findMp4Box(b, start, end, type) {
    for (const box of mp4Boxes(b, start, end)) if (box.type === type) return box;
    return null;
}

async function readMp4Cover(blob) {
    // moov はファイルの先頭にも末尾にもありうるので、トップレベルの箱をたどって探す
    let pos = 0;
    for (let n = 0; n < 1000 && pos + 8 <= blob.size; n++) {
        const h = await readBytes(blob, pos, 16);
        let size = u32be(h, 0), hdr = 8;
        const type = ascii(h, 4, 4);
        if (size === 1) {
            if (h.length < 16) return null;
            size = u32be(h, 8) * 0x100000000 + u32be(h, 12);
            hdr = 16;
        } else if (size === 0) {
            size = blob.size - pos;
        }
        if (size < hdr) return null;
        if (type === 'moov') return coverFromMoov(await readBytes(blob, pos + hdr, size - hdr));
        pos += size;
    }
    return null;
}

function coverFromMoov(b) {
    const metas = [];
    const udta = findMp4Box(b, 0, b.length, 'udta');
    if (udta) metas.push(findMp4Box(b, udta.start, udta.end, 'meta'));
    metas.push(findMp4Box(b, 0, b.length, 'meta'));
    for (const meta of metas) {
        if (!meta) continue;
        // ISO 形式の meta は version/flags の 4 バイトを持つ（QuickTime 形式は持たない）
        const start = ascii(b, meta.start + 4, 4) === 'hdlr' ? meta.start : meta.start + 4;
        const ilst = findMp4Box(b, start, meta.end, 'ilst');
        const covr = ilst && findMp4Box(b, ilst.start, ilst.end, 'covr');
        if (!covr) continue;
        for (const data of mp4Boxes(b, covr.start, covr.end)) {
            if (data.type !== 'data' || data.end - data.start <= 8) continue;
            const kind = u32be(b, data.start) & 0xffffff;
            const mime = kind === 14 ? 'image/png' : kind === 27 ? 'image/bmp' : 'image/jpeg';
            return imageBlob(b.subarray(data.start + 8, data.end), mime);
        }
    }
    return null;
}

// --- Ogg (Vorbis / Opus) ---
async function readOggCover(blob) {
    // コメントヘッダー（2 番目のパケット）が読み切れるまで、読む量を増やしていく
    let size = Math.min(blob.size, 1 << 20);
    for (;;) {
        const result = oggCommentPacket(await readBytes(blob, 0, size));
        if (result.complete || size >= blob.size || size >= (64 << 20)) {
            const pkt = result.packet;
            if (!pkt) return null;
            let pics = [];
            if (pkt[0] === 3 && ascii(pkt, 1, 6) === 'vorbis') pics = picturesFromVorbisComment(pkt, 7);
            else if (ascii(pkt, 0, 8) === 'OpusTags') pics = picturesFromVorbisComment(pkt, 8);
            const best = pics.reduce(betterPicture, null);
            return best ? best.blob : null;
        }
        size = Math.min(blob.size, size * 4);
    }
}

function oggCommentPacket(b) {
    let p = 0, serial = null, packetCount = 0;
    let parts = [];
    while (p + 27 <= b.length) {
        if (ascii(b, p, 4) !== 'OggS') return { complete: true, packet: null };
        const segments = b[p + 26];
        const dataStart = p + 27 + segments;
        if (dataStart > b.length) break;
        let dataLen = 0;
        for (let i = 0; i < segments; i++) dataLen += b[p + 27 + i];
        if (dataStart + dataLen > b.length) break;
        const pageSerial = u32le(b, p + 14);
        if (serial === null) serial = pageSerial;
        if (pageSerial === serial) {
            let q = dataStart;
            for (let i = 0; i < segments; i++) {
                const lace = b[p + 27 + i];
                if (packetCount === 1) parts.push(b.subarray(q, q + lace));
                q += lace;
                if (lace < 255) { // パケットの終わり
                    if (packetCount === 1) {
                        const total = parts.reduce((s, x) => s + x.length, 0);
                        const packet = new Uint8Array(total);
                        let o = 0;
                        for (const x of parts) { packet.set(x, o); o += x.length; }
                        return { complete: true, packet };
                    }
                    packetCount++;
                }
            }
        }
        p = dataStart + dataLen;
    }
    return { complete: false, packet: null };
}

// --- WAV / AIFF の ID3 チャンク ---
async function readChunkId3(blob, bigEndian) {
    let pos = 12;
    for (let n = 0; n < 1000 && pos + 8 <= blob.size; n++) {
        const h = await readBytes(blob, pos, 8);
        const id = ascii(h, 0, 4);
        const size = bigEndian ? u32be(h, 4) : u32le(h, 4);
        if (id === 'id3 ' || id === 'ID3 ') return (await readId3At(blob, pos + 8)).picture;
        pos += 8 + size + (size & 1);
    }
    return null;
}

// ===== 曲名 =====
// カバー画像は数百 KB あることが多いので、曲名のフレームだけを拾い読みする
async function extractTitle(file) {
    const head = await readBytes(file, 0, 12);
    if (head.length < 12) return null;
    const magic = ascii(head, 0, 4);
    if (magic.startsWith('ID3')) {
        const tag = await readId3Title(file, 0);
        if (tag.title) return tag.title;
        const next = await readBytes(file, tag.end, 4);
        if (next.length === 4 && ascii(next, 0, 4) === 'fLaC') return readFlacTitle(file, tag.end + 4);
        return null;
    }
    if (magic === 'fLaC') return readFlacTitle(file, 4);
    if (ascii(head, 4, 4) === 'ftyp') return readMp4Title(file);
    if (magic === 'OggS') return readOggTitle(file);
    if (magic === 'RIFF' && ascii(head, 8, 4) === 'WAVE') return readChunkId3Title(file, false);
    if (magic === 'FORM' && /^AIF[FC]$/.test(ascii(head, 8, 4))) return readChunkId3Title(file, true);
    return null;
}

const utf8 = new TextDecoder('utf-8');
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
let sjisStrict = null;
try { sjisStrict = new TextDecoder('shift_jis', { fatal: true }); } catch (e) { /* 使えない環境 */ }

function cleanText(s) {
    const t = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, 200) : null;
}

// ID3 の「ISO-8859-1」は、日本では Shift_JIS で書かれていることがある。UTF-8 → Shift_JIS → Latin-1 の順に試す
function decodeLegacy(b) {
    if (b.every((x) => x < 0x80)) return latin1(b);
    try { return utf8Strict.decode(b); } catch (e) { /* 次へ */ }
    if (sjisStrict) {
        try { return sjisStrict.decode(b); } catch (e) { /* 次へ */ }
    }
    return latin1(b);
}

function decodeId3Text(d) {
    if (!d || d.length < 2) return null;
    const enc = d[0];
    let b = d.subarray(1);
    if (enc === 1 || enc === 2) {
        let le = enc === 1;
        if (b[0] === 0xff && b[1] === 0xfe) { le = true; b = b.subarray(2); }
        else if (b[0] === 0xfe && b[1] === 0xff) { le = false; b = b.subarray(2); }
        let n = 0;
        while (n + 1 < b.length && !(b[n] === 0 && b[n + 1] === 0)) n += 2; // 値が複数あれば最初だけ
        return cleanText(new TextDecoder(le ? 'utf-16le' : 'utf-16be').decode(b.subarray(0, n)));
    }
    const z = b.indexOf(0);
    if (z >= 0) b = b.subarray(0, z);
    return cleanText(enc === 3 ? utf8.decode(b) : decodeLegacy(b));
}

const looksLikeFrame = (h, idLen) => h.length >= idLen && /^[A-Z0-9]+$/.test(ascii(h, 0, idLen));

// --- ID3v2: フレームの頭だけを読んで進み、曲名のフレームだけを中まで読む ---
async function readId3Title(src, offset) {
    const h = await readBytes(src, offset, 10);
    if (h.length < 10 || ascii(h, 0, 3) !== 'ID3') return { title: null, end: offset };
    const ver = h[3], flags = h[5];
    const size = syncsafe(h, 6);
    const end = offset + 10 + size + (ver === 4 && (flags & 0x10) ? 10 : 0);
    if (ver < 2 || ver > 4 || (ver === 2 && (flags & 0x40))) return { title: null, end };
    const want = ver === 2 ? 'TT2' : 'TIT2';
    const idLen = ver === 2 ? 3 : 4, hdrLen = ver === 2 ? 6 : 10;
    const tagEnd = offset + 10 + size;

    // タグ全体に非同期化がかかっていると（v2.2/2.3）フレームの位置がずれるので、全体を読んでから探す
    if (ver < 4 && (flags & 0x80)) {
        const body = removeUnsync(await readBytes(src, offset + 10, size));
        let pos = ver === 3 && (flags & 0x40) ? 4 + u32be(body, 0) : 0;
        while (pos + hdrLen <= body.length) {
            const id = ascii(body, pos, idLen);
            if (!/^[A-Z0-9]+$/.test(id)) break;
            const frameSize = ver === 2 ? u24be(body, pos + 3) : u32be(body, pos + 4);
            const start = pos + hdrLen;
            pos = start + frameSize;
            if (pos > body.length) break;
            if (id !== want) continue;
            const data = await decodeId3FrameData(body.subarray(start, pos), ver, ver === 2 ? 0 : body[start - 1], flags);
            return { title: decodeId3Text(data), end };
        }
        return { title: null, end };
    }

    let pos = offset + 10;
    if (ver >= 3 && (flags & 0x40)) {
        const x = await readBytes(src, pos, 4);
        if (x.length < 4) return { title: null, end };
        pos += ver === 3 ? 4 + u32be(x, 0) : syncsafe(x, 0);
    }
    for (let n = 0; n < 4096 && pos + hdrLen <= tagEnd; n++) {
        const fh = await readBytes(src, pos, hdrLen);
        if (!looksLikeFrame(fh, idLen)) break; // パディング
        const id = ascii(fh, 0, idLen);
        let frameSize;
        if (ver === 2) frameSize = u24be(fh, 3);
        else if (ver === 3) frameSize = u32be(fh, 4);
        else frameSize = await id3v24FrameSizeAt(src, pos, fh, tagEnd);
        const frameFlags = ver === 2 ? 0 : fh[9];
        const start = pos + hdrLen;
        pos = start + frameSize;
        if (pos > tagEnd) break;
        if (id !== want) continue;
        const data = await decodeId3FrameData(await readBytes(src, start, frameSize), ver, frameFlags, flags);
        return { title: decodeId3Text(data), end };
    }
    return { title: null, end };
}

// id3v24FrameSize と同じ見分け方を、全体を読まずに行う
async function id3v24FrameSizeAt(src, pos, fh, tagEnd) {
    const safe = syncsafe(fh, 4), plain = u32be(fh, 4);
    if (safe === plain) return safe;
    const looksValid = async (p) => {
        if (p === tagEnd) return true;
        if (p > tagEnd) return false;
        const nh = await readBytes(src, p, 4);
        return looksLikeFrame(nh, 4) || (nh.length > 0 && nh.every((x) => x === 0));
    };
    if (!(await looksValid(pos + 10 + safe)) && (await looksValid(pos + 10 + plain))) return plain;
    return safe;
}

// --- FLAC: ブロックの頭だけを読んで進み、VORBIS_COMMENT だけを中まで読む ---
async function readFlacTitle(src, pos) {
    for (let n = 0; n < 256; n++) {
        const h = await readBytes(src, pos, 4);
        if (h.length < 4) break;
        const isLast = h[0] & 0x80, type = h[0] & 0x7f, len = u24be(h, 1);
        if (type === 4) return vorbisTitle(await readBytes(src, pos + 4, len), 0);
        if (isLast) break;
        pos += 4 + len;
    }
    return null;
}

// Vorbis コメントの TITLE（p はベンダー文字列の長さの位置）
function vorbisTitle(b, p) {
    if (p + 4 > b.length) return null;
    p += 4 + u32le(b, p);
    if (p + 4 > b.length) return null;
    const count = u32le(b, p); p += 4;
    for (let i = 0; i < count && p + 4 <= b.length; i++) {
        const len = u32le(b, p); p += 4;
        const c = b.subarray(p, p + len); p += len;
        const eq = c.indexOf(0x3d); // '='
        if (eq !== 5 || latin1(c.subarray(0, 5)).toUpperCase() !== 'TITLE') continue;
        const t = cleanText(utf8.decode(c.subarray(eq + 1)));
        if (t) return t;
    }
    return null;
}

// --- MP4 / M4A: moov → (udta →) meta → ilst → ©nam → data を、箱の頭だけ読んでたどる ---
async function boxAt(src, pos, limit) {
    if (pos + 8 > limit) return null;
    const h = await readBytes(src, pos, 16);
    if (h.length < 8) return null;
    let size = u32be(h, 0), hdr = 8;
    const type = ascii(h, 4, 4);
    if (size === 1) {
        if (h.length < 16) return null;
        size = u32be(h, 8) * 0x100000000 + u32be(h, 12);
        hdr = 16;
    } else if (size === 0) {
        size = limit - pos;
    }
    if (size < hdr || pos + size > limit) return null;
    return { type, start: pos + hdr, end: pos + size };
}

async function childBox(src, start, end, type) {
    for (let p = start, n = 0; n < 1000; n++) {
        const box = await boxAt(src, p, end);
        if (!box) return null;
        if (box.type === type) return box;
        p = box.end;
    }
    return null;
}

async function readMp4Title(src) {
    const moov = await childBox(src, 0, src.size, 'moov');
    if (!moov) return null;
    const metas = [];
    const udta = await childBox(src, moov.start, moov.end, 'udta');
    if (udta) metas.push(await childBox(src, udta.start, udta.end, 'meta'));
    metas.push(await childBox(src, moov.start, moov.end, 'meta'));
    for (const meta of metas) {
        if (!meta) continue;
        // ISO 形式の meta は version/flags の 4 バイトを持つ（QuickTime 形式は持たない）
        const peek = await readBytes(src, meta.start + 4, 4);
        const start = ascii(peek, 0, 4) === 'hdlr' ? meta.start : meta.start + 4;
        const ilst = await childBox(src, start, meta.end, 'ilst');
        const nam = ilst && await childBox(src, ilst.start, ilst.end, '©nam');
        const data = nam && await childBox(src, nam.start, nam.end, 'data');
        if (!data || data.end - data.start <= 8) continue;
        const b = await readBytes(src, data.start, Math.min(data.end - data.start, 4096));
        const kind = u32be(b, 0) & 0xffffff; // 1 = UTF-8, 2 = UTF-16
        const text = b.subarray(8);
        const t = cleanText(kind === 2 ? new TextDecoder('utf-16be').decode(text) : utf8.decode(text));
        if (t) return t;
    }
    return null;
}

// --- Ogg (Vorbis / Opus) ---
async function readOggTitle(src) {
    let size = Math.min(src.size, 256 * 1024);
    for (;;) {
        const result = oggCommentPacket(await readBytes(src, 0, size));
        if (result.complete || size >= src.size || size >= MAX_TITLE_FETCH) {
            const pkt = result.packet;
            if (!pkt) return null;
            if (pkt[0] === 3 && ascii(pkt, 1, 6) === 'vorbis') return vorbisTitle(pkt, 7);
            if (ascii(pkt, 0, 8) === 'OpusTags') return vorbisTitle(pkt, 8);
            return null;
        }
        size = Math.min(src.size, size * 4, MAX_TITLE_FETCH);
    }
}

// --- WAV / AIFF の ID3 チャンク ---
async function readChunkId3Title(src, bigEndian) {
    let pos = 12;
    for (let n = 0; n < 1000 && pos + 8 <= src.size; n++) {
        const h = await readBytes(src, pos, 8);
        const id = ascii(h, 0, 4);
        const size = bigEndian ? u32be(h, 4) : u32le(h, 4);
        if (id === 'id3 ' || id === 'ID3 ') return (await readId3Title(src, pos + 8)).title;
        pos += 8 + size + (size & 1);
    }
    return null;
}
