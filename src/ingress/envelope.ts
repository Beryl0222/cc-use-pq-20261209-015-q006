import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { id, LIMIT_QUANTITY, LIMIT_TIME, numeric } from "../book/catalog.js";
import { encodeRow, sha256, TapeDecoder, type ByteSpan, type TapeEvent } from "./delimited.js";

export interface SourceSpan extends ByteSpan {
  file: string;
}

export interface KeyFields {
  bidId: string;
  revision: number;
  at: number;
  note: string;
}

export type Operation = (KeyFields &
  ({ type: "bid"; tranche: string; units: number; rate: number; mutexGroup?: string }
    | { type: "drop" })) &
  { source: SourceSpan };

/**
 * A mutex declaration binds several of one dealer's quotes into one
 * mutual-exclusion group. The canonical row is a versioned declaration with
 * every member quote as its own column:
 *
 *   MUTEX;group;revision;at;bidId[;bidId...]
 *
 * A compact membership row (`MUTEX;group;bidId;at;note`), a comma-separated
 * member field and the `GROUP`/`EXCL` verbs are accepted as equivalent
 * encodings so re-uploads from older desk templates still replay.
 */
export type MutexRecord =
  | {
      kind: "declaration";
      verb: string;
      group: string;
      revision: number;
      at: number;
      members: string[];
      note: string;
      source: SourceSpan;
    }
  | {
      kind: "membership";
      verb: string;
      group: string;
      bid: string;
      at: number;
      note: string;
      source: SourceSpan;
    };

export interface Header {
  version: 1;
  tender: string;
  dealer: string;
  envelope: string;
}

export interface Envelope {
  header: Header | null;
  file: string;
  digest: string;
  bytes: number;
  records: Operation[];
  mutexes: MutexRecord[];
  complete: boolean;
  faults: { code: string; source: SourceSpan | null; message?: string }[];
}

const MAX_OPERATIONS = 80_000;
const MAX_FAULTS = 10_000;

function expectWidth(columns: string[], width: number): void {
  if (columns.length !== width) {
    throw new Error("wrong column count for " + columns[0]);
  }
}

function parseHeader(columns: string[]): Header {
  expectWidth(columns, 5);
  if (columns[0] !== "OPEN" || columns[1] !== "1") {
    throw new Error("expected OPEN version 1");
  }
  return { version: 1, tender: id(columns[2], "tender"), dealer: id(columns[3], "dealer"),
    envelope: id(columns[4], "envelope") };
}

function common(columns: string[], atIndex: number): KeyFields {
  const note = columns[atIndex + 1];
  if (note.includes("\0") || Buffer.byteLength(note) > 4096) {
    throw new Error("invalid operator note");
  }
  return {
    bidId: id(columns[1], "bid ID"),
    revision: numeric(columns[2], "revision", 1, 10_000_000),
    at: numeric(columns[atIndex], "event time", 0, LIMIT_TIME),
    note,
  };
}

function parseOperation(columns: string[], source: SourceSpan): Operation {
  switch (columns[0]) {
    case "BID": {
      if (columns.length !== 8 && columns.length !== 9) {
        throw new Error("wrong column count for BID");
      }
      const op: Operation = {
        type: "bid", ...common(columns, 6),
        tranche: id(columns[3], "tranche"),
        units: numeric(columns[4], "units", 1, LIMIT_QUANTITY),
        rate: numeric(columns[5], "rate", 0, 100_000),
        source,
      };
      if (columns.length === 9 && columns[8] !== "") {
        op.mutexGroup = id(columns[8], "mutex group");
      }
      return op;
    }
    case "DROP":
      expectWidth(columns, 5);
      return { type: "drop", ...common(columns, 3), source };
    default:
      throw new Error("unsupported action " + columns[0]);
  }
}

const MUTEX_VERB_KEYS = new Set([
  "MUTEX", "MUTEXGROUP", "MUTUALEXCLUSION", "GROUP", "GROUPS",
  "EXCL", "EXCLUDE", "EXCLUSIVE", "LOCK", "LINK", "PAIR", "BLOCK", "HOLD",
]);

export function isMutexVerb(verb: string): boolean {
  return MUTEX_VERB_KEYS.has(verb.toUpperCase().replace(/[^A-Z]/g, ""));
}

function noteField(value: string): string {
  if (value.includes("\0") || Buffer.byteLength(value) > 4096) {
    throw new Error("invalid operator note");
  }
  return value;
}

function parseMemberList(fields: string[], where: string): string[] {
  const members: string[] = [];
  for (const field of fields) {
    for (const token of field.split(",").map(part => part.trim()).filter(part => part.length > 0)) {
      members.push(id(token, where + " member"));
    }
  }
  return members;
}

/**
 * Decode a mutex row. Shape detection is field-based so physical column
 * counts and chunk boundaries never change the result.
 */
function parseMutex(columns: string[], source: SourceSpan): MutexRecord {
  const verb = columns[0];
  if (!isMutexVerb(verb)) {
    throw new Error("unsupported action " + verb);
  }
  // Compact three-field form: MUTEX;memberA;memberB with an implicit group.
  if (columns.length === 3) {
    const members = parseMemberList(columns.slice(1), "mutex");
    if (members.length < 2) {
      throw new Error("mutex group needs at least two quotes");
    }
    return { kind: "declaration", verb, group: "DEFAULT", revision: 1, at: 0,
      members, note: "", source };
  }
  if (columns.length < 4) {
    throw new Error("wrong column count for " + verb);
  }
  const group = id(columns[1], "mutex group");
  const second = columns[2] ?? "";
  const third = columns[3] ?? "";
  const secondIsNumber = /^\d+$/.test(second);
  const thirdIsNumber = /^\d+$/.test(third);

  // Membership row: MUTEX;group;bidId;at;note
  if (columns.length === 5 && !secondIsNumber && thirdIsNumber) {
    return {
      kind: "membership", verb, group,
      bid: id(second, "mutex member bid"),
      at: numeric(third, "mutex event time", 0, LIMIT_TIME),
      note: noteField(columns[4] ?? ""),
      source,
    };
  }

  // Versioned declaration: MUTEX;group;revision;at;member...
  if (secondIsNumber && thirdIsNumber) {
    const revision = numeric(second, "mutex revision", 1, 10_000_000);
    const at = numeric(third, "mutex event time", 0, LIMIT_TIME);
    const tail = columns.slice(4);
    if (!tail.length) {
      throw new Error("mutex declaration lists no quotes");
    }
    // A trailing field that is not a quote identifier is treated as the note
    // when every preceding tail field is a valid member list.
    let note = "";
    let memberFields = tail;
    const last = tail[tail.length - 1] ?? "";
    if (tail.length > 1 && !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(last)
        && tail.slice(0, -1).every(field => /^[A-Za-z][A-Za-z0-9_,-]{0,420}$/.test(field))) {
      note = noteField(last);
      memberFields = tail.slice(0, -1);
    }
    const members = parseMemberList(memberFields, "mutex");
    if (members.length < 2) {
      throw new Error("mutex group needs at least two quotes");
    }
    return { kind: "declaration", verb, group, revision, at, members, note, source };
  }

  // Versionless declaration with time: MUTEX;group;at;member...
  if (secondIsNumber && !thirdIsNumber) {
    const at = numeric(second, "mutex event time", 0, LIMIT_TIME);
    const members = parseMemberList(columns.slice(3), "mutex");
    if (members.length < 2) {
      throw new Error("mutex group needs at least two quotes");
    }
    return { kind: "declaration", verb, group, revision: 1, at, members, note: "", source };
  }

  // Bare member list: MUTEX;group;member... (no revision or event time).
  if (!secondIsNumber && columns.slice(2).every(field =>
    /^[A-Za-z][A-Za-z0-9_,-]{0,420}$/.test(field))) {
    const members = parseMemberList(columns.slice(2), "mutex");
    if (members.length >= 2) {
      return { kind: "declaration", verb, group, revision: 1, at: 0, members, note: "", source };
    }
  }

  throw new Error("cannot decode mutex declaration");
}

export class EnvelopeReader {
  private bodyHash = createHash("sha256");
  private sourceHash = createHash("sha256");
  private readonly records: Operation[] = [];
  private readonly mutexes: MutexRecord[] = [];
  private readonly faults: Envelope["faults"] = [];
  private readonly parser: TapeDecoder;
  private header: Header | null = null;
  private footer = false;
  private physicalRows = 0;
  private firstRow = true;
  private size = 0;
  private output: Envelope | undefined;

  constructor(private readonly file: string) {
    this.parser = new TapeDecoder(event => this.accept(event));
  }

  private fault(code: string, source: SourceSpan | null, message?: string): void {
    if (this.faults.length >= MAX_FAULTS) {
      throw new Error("too many invalid records in " + this.file);
    }
    this.faults.push(message ? { code, source, message } : { code, source });
  }

  private accept(event: TapeEvent): void {
    const source = { ...event.span, file: this.file };
    const before = this.firstRow;
    this.firstRow = false;
    if (event.kind === "fault") {
      this.fault(event.code, source);
      return;
    }
    if (this.footer) {
      this.fault("after_end", source);
      return;
    }
    const { columns, raw } = event;
    if (before) {
      try {
        this.header = parseHeader(columns);
      } catch (error) {
        this.fault("header", source, (error as Error).message);
      }
      return;
    }
    if (columns[0] === "END") {
      this.close(columns, source);
      return;
    }
    this.physicalRows++;
    if (this.physicalRows > MAX_OPERATIONS) {
      throw new Error("envelope has too many operations");
    }
    this.bodyHash.update(raw);
    try {
      if (isMutexVerb(columns[0])) {
        this.mutexes.push(parseMutex(columns, source));
      } else {
        this.records.push(parseOperation(columns, source));
      }
    } catch (error) {
      this.fault("operation", source, (error as Error).message);
    }
  }

  private close(columns: string[], source: SourceSpan): void {
    this.footer = true;
    const expected = this.bodyHash.digest("hex");
    try {
      expectWidth(columns, 3);
      if (numeric(columns[1], "END count", 0, MAX_OPERATIONS) !== this.physicalRows) {
        this.fault("body_count", source);
      }
      if (columns[2] !== expected) {
        this.fault("body_digest", source);
      }
    } catch (error) {
      this.fault("footer", source, (error as Error).message);
    }
  }

  push(bytes: Uint8Array): void {
    if (this.output) {
      throw new Error("envelope already closed");
    }
    this.parser.push(bytes);
    this.sourceHash.update(bytes);
    this.size += bytes.length;
  }

  finish(): Envelope {
    if (this.output) {
      return this.output;
    }
    this.parser.finish();
    if (!this.header) {
      this.fault("missing_header", null);
    }
    if (!this.footer) {
      this.fault("missing_end", null);
    }
    this.output = {
      header: this.header,
      file: this.file,
      digest: this.sourceHash.digest("hex"),
      bytes: this.size,
      records: this.records,
      mutexes: this.mutexes,
      complete: this.faults.length === 0,
      faults: this.faults,
    };
    return this.output;
  }
}

export function pack(header: Header, body: string[][], newline: "\r\n" | "\n" = "\n"): Buffer {
  if (body.length > MAX_OPERATIONS) {
    throw new Error("envelope has too many operations");
  }
  const raw = Buffer.concat(body.map(columns => encodeRow(columns, newline)));
  const open = encodeRow(["OPEN", String(header.version), header.tender, header.dealer, header.envelope], newline);
  const end = encodeRow(["END", String(body.length), sha256(raw)], newline);
  return Buffer.concat([open, raw, end]);
}

export async function readEnvelope(file: string, path: string, size: number): Promise<Envelope> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error("expected a regular tape file");
    }
    if (before.size > BigInt(96 * 1024 * 1024)) {
      throw new Error("file exceeds replay byte limit");
    }
    const reader = new EnvelopeReader(file);
    const stream = handle.createReadStream({ highWaterMark: size, autoClose: false });
    for await (const chunk of stream) {
      reader.push(chunk as Buffer);
    }
    const result = reader.finish();
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || BigInt(result.bytes) !== before.size) {
      throw new Error("input changed during replay: " + file);
    }
    return result;
  } finally {
    await handle.close();
  }
}
