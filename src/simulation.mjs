import { randomUUID } from 'node:crypto';

// The simulator has no network client, credential access or live-mode fallback.
export class SimulatedMailbox {
  constructor({ store, clock = Date.now }) {
    this.db = store.db;
    this.clock = clock;
    this.connected = true;
  }
  state() {
    return {
      connected: this.connected,
      account: this.connected ? 'workspace@reachbot.example' : '',
      authorizing: false,
      error: '',
    };
  }
  async connect() {
    this.connected = true;
    return '';
  }
  async disconnect() {
    this.connected = false;
  }
  close() {}
  record(threadId, kind, extra = {}) {
    const message = {
      id: randomUUID(),
      threadId,
      kind,
      at: new Date(this.clock()).toISOString(),
      ...extra,
    };
    this.db
      .prepare('INSERT INTO simulation_messages VALUES(?,?,?)')
      .run(message.id, threadId, JSON.stringify(message));
    return message;
  }
  async send({ account, to, messageId, threadId, beforeSend }) {
    if (!this.connected || this.state().account !== account) throw Error();
    beforeSend();
    const msg = this.record(threadId ?? randomUUID(), 'own', { messageId, to });
    return { id: msg.id, threadId: msg.threadId };
  }
  async lookup({ messageId, to, threadId }) {
    const row = this.db
      .prepare(
        "SELECT body FROM simulation_messages WHERE json_extract(body,'$.messageId')=? AND json_extract(body,'$.to')=?",
      )
      .get(messageId, to);
    if (!row) return null;
    const result = JSON.parse(row.body);
    if (threadId && result.threadId !== threadId) return null;
    return { id: result.id, threadId: result.threadId };
  }
  async thread({ threadId }) {
    return this.db
      .prepare('SELECT body FROM simulation_messages WHERE thread=? ORDER BY rowid')
      .all(threadId)
      .map((r) => JSON.parse(r.body));
  }
}
