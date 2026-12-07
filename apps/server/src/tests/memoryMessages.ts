import type { WireMessage } from '@pookie/shared';
import type { MessageStore, NewCopy, StatusChange } from '../stores/types';

interface Row extends WireMessage {
  owner: string;
}

/** In-memory MessageStore with the same contract as the Mongo one. */
export class MemoryMessageStore implements MessageStore {
  readonly rows: Row[] = [];
  readonly blocks = new Set<string>(); // "blocker:blocked"
  private readonly counters = new Map<string, number>();

  block(blocker: string, blocked: string): void {
    this.blocks.add(`${blocker}:${blocked}`);
  }

  async addCopy(copy: NewCopy) {
    const existing = this.rows.find(
      (r) => r.owner === copy.owner && r.sender === copy.sender && r.clientId === copy.clientId,
    );
    if (existing) return { message: this.wire(existing), created: false };
    const seq = (this.counters.get(copy.owner) ?? 0) + 1;
    this.counters.set(copy.owner, seq);
    const row: Row = {
      owner: copy.owner,
      seq,
      messageId: copy.messageId,
      sender: copy.sender,
      senderDevice: copy.senderDevice,
      conversationId: copy.conversationId,
      kind: copy.kind ?? 'direct',
      class: copy.class,
      clientId: copy.clientId,
      ...(copy.envelopes ? { envelopes: copy.envelopes } : {}),
      ...(copy.groupPayload ? { groupPayload: copy.groupPayload } : {}),
      status: 'sent',
      createdAt: new Date(0).toISOString(),
      ...(copy.expiresAt ? { expiresAt: copy.expiresAt.toISOString() } : {}),
    };
    this.rows.push(row);
    return { message: this.wire(row), created: true };
  }

  async listAfter(owner: string, afterSeq: number, limit: number) {
    return this.rows
      .filter((r) => r.owner === owner && r.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
      .map((r) => this.wire(r));
  }

  async markDelivered(owner: string, seqs: number[]) {
    const out: StatusChange[] = [];
    for (const r of this.rows) {
      if (r.owner === owner && r.sender !== owner && seqs.includes(r.seq) && r.status === 'sent') {
        r.status = 'delivered';
        out.push({ sender: r.sender, messageId: r.messageId, clientId: r.clientId, status: 'delivered' });
      }
    }
    return out;
  }

  async markRead(owner: string, conversationId: string, upToSeq: number) {
    const out: StatusChange[] = [];
    for (const r of this.rows) {
      if (
        r.owner === owner &&
        r.sender !== owner &&
        r.conversationId === conversationId &&
        r.seq <= upToSeq &&
        r.status !== 'read'
      ) {
        r.status = 'read';
        out.push({ sender: r.sender, messageId: r.messageId, clientId: r.clientId, status: 'read' });
      }
    }
    return out;
  }

  async isBlocked(blocker: string, blocked: string) {
    return this.blocks.has(`${blocker}:${blocked}`);
  }

  private wire(r: Row): WireMessage {
    const copy: Partial<Row> = { ...r };
    delete copy.owner;
    return copy as WireMessage;
  }
}
