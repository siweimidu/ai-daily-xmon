// 本地版 store / bucket：接口和 D1Store 一致，落硬盘。用途是无凭据干跑验证。
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { keyFor, priorityFor } from "../../worker/src/archive.js";

const EMPTY = () => ({ accounts: {}, tweets: {}, media: [], runs: [] });

export class LocalStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, "state.json");
    fs.mkdirSync(dir, { recursive: true });
    this.state = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : EMPTY();
    for (const k of Object.keys(EMPTY())) this.state[k] ??= EMPTY()[k];
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2));
  }

  seedAccounts(list) {
    for (const a of list) {
      this.state.accounts[a.handle] ??= {
        handle: a.handle,
        tier: a.tier,
        last_seen_ts: a.last_seen_ts ?? 0,
        last_poll_ts: 0,
        fail_count: 0,
        last_error: null,
      };
    }
    this.save();
  }

  async getAccountsForShard() {
    return Object.values(this.state.accounts);
  }

  async applyAccountUpdates(updates) {
    for (const u of updates || []) {
      const a = this.state.accounts[u.handle];
      if (!a) continue;
      a.last_poll_ts = u.pollTs;
      if (u.seenTs) a.last_seen_ts = Math.max(a.last_seen_ts ?? 0, u.seenTs);
      if (u.error) {
        a.fail_count = (a.fail_count ?? 0) + 1;
        a.last_error = u.error;
      } else {
        a.fail_count = 0;
        a.last_error = null;
      }
    }
    this.save();
  }

  async touchAccount(handle) {
    const a = this.state.accounts[handle];
    if (a) a.last_poll_ts = Math.floor(Date.now() / 1000);
    this.save();
  }

  async commitSeen(handle, newestTs) {
    const a = this.state.accounts[handle];
    if (a) {
      a.last_seen_ts = Math.max(a.last_seen_ts, newestTs);
      a.last_poll_ts = Math.floor(Date.now() / 1000);
      a.fail_count = 0;
    }
    this.save();
  }

  async recordPollFailure(handle, error) {
    const a = this.state.accounts[handle];
    if (a) {
      a.fail_count = (a.fail_count ?? 0) + 1;
      a.last_error = String(error).slice(0, 300);
    }
    this.save();
  }

  async saveTweets(rows) {
    let n = 0;
    for (const r of rows) {
      if (this.state.tweets[r.id]) continue;
      this.state.tweets[r.id] = r;
      n++;
    }
    this.save();
    return n;
  }

  async enqueueMedia(items) {
    for (const m of items) {
      const id = `${m.tweet_id}:${m.kind}:${m.idx}`;
      if (this.state.media.some((x) => x.localId === id)) continue;
      this.state.media.push({
        localId: id,
        id: this.state.media.length + 1,
        tweet_id: m.tweet_id,
        kind: m.kind,
        idx: m.idx,
        src_url: m.src_url,
        r2_key: keyFor({ tweetId: m.tweet_id, createdAt: m.created_at, kind: m.kind, idx: m.idx, ext: m.ext ?? (m.kind === "video" ? "mp4" : "jpg") }),
        priority: priorityFor(m.kind),
        tries: 0,
        state: "pending",
      });
    }
    this.save();
  }

  async takeMedia(limit) {
    return this.state.media
      .filter((m) => m.state === "pending")
      .sort((a, b) => a.priority - b.priority || a.id - b.id)
      .slice(0, limit);
  }

  async markMedia(id, state, error, bytes) {
    const m = this.state.media.find((x) => x.id === id);
    if (m) {
      m.state = state;
      m.last_error = error;
      if (bytes) m.bytes = bytes;
    }
    this.save();
  }

  async recordRun(row) {
    this.state.runs.push(row);
    this.save();
  }
}

/** 最小桶实现：put(key, stream|buffer) 直接写文件 */
export class LocalBucket {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  async put(key, body) {
    const dest = path.join(this.dir, key);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (body && typeof body.getReader === "function") {
      await pipeline(Readable.fromWeb(body), fs.createWriteStream(dest));
    } else if (body instanceof Uint8Array) {
      fs.writeFileSync(dest, body);
    } else {
      throw new Error("unsupported body");
    }
  }
}
