import type { Terms } from "../book/catalog.js";
import type { ActiveBid, Book } from "../book/reconcile.js";
import type { SourceSpan } from "../ingress/envelope.js";
import { allocateBids, priority, type Share, type TrancheAward } from "./allocate.js";
import type { Review } from "../receipt/release.js";

/**
 * Mutual-exclusion groups.
 *
 * A group is filed by one dealer and names several of its quotes (bid ids,
 * or tranche keys as shorthand for the dealer's quote in that tenor). The
 * ordinary per-tenor allocation is first computed as the reference
 * (`baseline`). When several group members would be awarded in different
 * tenors, exactly one member is kept: the unique baseline winner when there
 * is only one, otherwise the member that wins the house priority order
 * (event time, dealer, bid id — the same order used for remainder ties).
 * Every other member is vacated and its tranche is re-run with those quotes
 * removed, so the released capacity is redistributed by the original
 * low-rate-first / pro-rata / remainder rules to the still-eligible
 * candidates of the correct tenor.
 *
 * A declaration revision that is incomplete, references an unknown quote or
 * conflicts with the previous revision is rejected; the last valid group
 * scope stays in force and no partial quota is released early. Identical
 * re-uploads (including from separate files/envelopes) collapse to one
 * declaration and one group.
 */

export type MutexDeclarationStatus = "applied" | "duplicate" | "rejected";

export interface MutexDeclarationView {
  dealer: string;
  group: string;
  kind: "declaration" | "membership" | "bid-annotation";
  verb: string;
  revision: number | null;
  at: number;
  members: string[];
  status: MutexDeclarationStatus;
  cause: string;
  message?: string;
  file: string;
  source: SourceSpan;
}

export interface MutexMemberView {
  bid: string;
  tranche: string;
  revision: number;
  units: number;
  rate: number;
  at: number;
  source: SourceSpan;
  baselineAwarded: number;
  finalAwarded: number;
}

export interface MutexChoice {
  bid: string;
  tranche: string;
  revision: number;
  reason: "sole_winner" | "priority";
  at: number;
}

export interface MutexReleaseRecipient {
  dealer: string;
  bid: string;
  tranche: string;
  baseline: number;
  final: number;
  added: number;
}

export interface MutexRelease {
  group: string;
  dealer: string;
  tranche: string;
  bid: string;
  revision: number;
  releasedUnits: number;
  recipients: MutexReleaseRecipient[];
}

export interface MutexFlowRelease {
  group: string;
  dealer: string;
  bid: string;
  releasedUnits: number;
}

export interface MutexFlow {
  tranche: string;
  baselineAwards: number;
  finalAwards: number;
  baselineUnsold: number;
  finalUnsold: number;
  releases: MutexFlowRelease[];
  recipients: MutexReleaseRecipient[];
}

export interface MutexGroupView {
  dealer: string;
  id: string;
  state: "active" | "empty" | "conflicted";
  scopeRevision: number | null;
  memberTokens: string[];
  members: MutexMemberView[];
  missingTokens: string[];
  chosen: MutexChoice | null;
  /** Alias of `chosen` for callers that name the resolved selection this way. */
  selected: MutexChoice | null;
  vacated: { bid: string; tranche: string; revision: number; releasedUnits: number }[];
  releases: MutexRelease[];
  declarations: MutexDeclarationView[];
  source: SourceSpan | null;
}

export interface MutexIntegrityViolation {
  group: string;
  dealer: string;
  tranches: string[];
  bids: string[];
}

export interface MutexIntegrity {
  ok: boolean;
  groupsChecked: number;
  linesChecked: number;
  violations: MutexIntegrityViolation[];
}

export interface MutexReport {
  version: 1;
  settled: boolean;
  groups: MutexGroupView[];
  declarations: MutexDeclarationView[];
  flows: MutexFlow[];
  releases: MutexRelease[];
  integrity: MutexIntegrity;
}

export interface ResolvedMutex {
  report: MutexReport;
  tranches: TrancheAward[];
}

interface GroupState {
  dealer: string;
  id: string;
  tokens: string[];
  scopeRevision: number | null;
  scopeSource: SourceSpan | null;
  seenRevisions: Map<number, string>;
  facts: Map<string, MutexDeclarationView>;
  trail: MutexDeclarationView[];
  conflicted: boolean;
}

interface BuiltGroup {
  state: GroupState;
  resolved: ActiveBid[];
  missingTokens: string[];
  chosenBid: ActiveBid | null;
  reason: MutexChoice["reason"] | null;
}

const textOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const bidKey = (dealer: string, bid: string): string => dealer + "/" + bid;

export function emptyMutexReport(): MutexReport {
  return {
    version: 1,
    settled: true,
    groups: [],
    declarations: [],
    flows: [],
    releases: [],
    integrity: { ok: true, groupsChecked: 0, linesChecked: 0, violations: [] },
  };
}

function shareIndex(tranches: TrancheAward[]): {
  byKey: Map<string, Share>;
  byTranche: Map<string, Share[]>;
  lines: number;
} {
  const byKey = new Map<string, Share>();
  const byTranche = new Map<string, Share[]>();
  let lines = 0;
  for (const tranche of tranches) {
    const shares: Share[] = [];
    for (const level of tranche.levels) {
      for (const share of level.order) {
        shares.push(share);
        byKey.set(`${share.dealer}/${tranche.tranche}/${share.bid}`, share);
        if (share.awarded > 0) {
          lines++;
        }
      }
    }
    byTranche.set(tranche.tranche, shares);
  }
  return { byKey, byTranche, lines };
}

export function evaluateMutexIntegrity(
  groups: MutexGroupView[],
  tranches: TrancheAward[],
): MutexIntegrity {
  let linesChecked = 0;
  for (const tranche of tranches) {
    for (const level of tranche.levels) {
      for (const share of level.order) {
        if (share.awarded > 0) {
          linesChecked++;
        }
      }
    }
  }
  const violations: MutexIntegrityViolation[] = [];
  for (const group of groups) {
    const occupied = new Map<string, string[]>();
    for (const member of group.members) {
      if (member.finalAwarded <= 0) {
        continue;
      }
      const bids = occupied.get(member.tranche) ?? [];
      bids.push(member.bid);
      occupied.set(member.tranche, bids);
    }
    if (occupied.size > 1) {
      violations.push({
        group: group.id,
        dealer: group.dealer,
        tranches: [...occupied.keys()].sort(textOrder),
        bids: [...occupied.values()].flat(),
      });
    }
  }
  return { ok: violations.length === 0, groupsChecked: groups.length, linesChecked, violations };
}

export function checkReviewMutex(review: Review): MutexIntegrity {
  return evaluateMutexIntegrity(review.mutex.groups, review.tranches);
}

export function resolveMutex(terms: Terms, book: Book): ResolvedMutex {
  const annotated = book.active.filter(bid => Boolean(bid.mutexGroup));
  if (book.mutexes.length === 0 && annotated.length === 0) {
    return { report: emptyMutexReport(), tranches: allocateBids(terms, book.active) };
  }

  const trancheKeys = new Set(terms.tranches.map(tranche => tranche.key));
  const knownBids = new Map<string, Set<string>>();
  const rememberBid = (dealer: string, bid: string): void => {
    const set = knownBids.get(dealer) ?? new Set<string>();
    set.add(bid);
    knownBids.set(dealer, set);
  };
  for (const decision of book.decisions) {
    if (decision.status === "applied") {
      rememberBid(decision.dealer, decision.bidId);
    }
  }
  for (const bid of book.active) {
    rememberBid(bid.dealer, bid.id);
  }

  const activeByBid = new Map<string, ActiveBid>();
  const activeByDealerTranche = new Map<string, ActiveBid[]>();
  for (const bid of book.active) {
    activeByBid.set(bidKey(bid.dealer, bid.id), bid);
    const sectionKey = bid.dealer + "/" + bid.tranche;
    const section = activeByDealerTranche.get(sectionKey) ?? [];
    section.push(bid);
    activeByDealerTranche.set(sectionKey, section);
  }

  const states = new Map<string, GroupState>();
  const declarations: MutexDeclarationView[] = [];
  const stateFor = (dealer: string, id: string): GroupState => {
    const key = bidKey(dealer, id);
    let state = states.get(key);
    if (!state) {
      state = {
        dealer, id, tokens: [], scopeRevision: null, scopeSource: null,
        seenRevisions: new Map(), facts: new Map(), trail: [], conflicted: false,
      };
      states.set(key, state);
    }
    return state;
  };
  const addToken = (state: GroupState, token: string): void => {
    if (!state.tokens.includes(token)) {
      state.tokens.push(token);
    }
  };
  const tokenKnown = (dealer: string, token: string): boolean =>
    knownBids.get(dealer)?.has(token) === true || trancheKeys.has(token);

  const filings = [...book.mutexes].sort((a, b) =>
    textOrder(a.record.group, b.record.group)
    || a.record.at - b.record.at
    || ((a.record.kind === "declaration" ? a.record.revision : 0)
      - (b.record.kind === "declaration" ? b.record.revision : 0))
    || textOrder(a.record.source.file, b.record.source.file)
    || a.record.source.from - b.record.source.from);

  for (const filing of filings) {
    const { dealer, record } = filing;
    const state = stateFor(dealer, record.group);
    const base = {
      dealer, group: record.group, verb: record.verb, at: record.at,
      file: record.source.file, source: record.source,
    };

    if (record.kind === "membership") {
      const view: MutexDeclarationView = {
        ...base, kind: "membership", revision: null, members: [record.bid],
        status: "applied", cause: "member_declared",
      };
      if (state.facts.has(record.bid)) {
        view.status = "duplicate";
        view.cause = "repeated";
      } else if (!tokenKnown(dealer, record.bid)) {
        view.status = "rejected";
        view.cause = "unknown_member";
        view.message = "mutex member " + record.bid + " has no registered quote for this dealer";
      } else {
        state.facts.set(record.bid, view);
        addToken(state, record.bid);
      }
      state.trail.push(view);
      declarations.push(view);
      continue;
    }

    const signature = JSON.stringify([record.revision, record.at, record.members]);
    const view: MutexDeclarationView = {
      ...base, kind: "declaration", revision: record.revision,
      members: [...record.members], status: "applied", cause: "declared",
    };
    const seenSignature = state.seenRevisions.get(record.revision);
    if (seenSignature !== undefined) {
      if (seenSignature === signature) {
        view.status = "duplicate";
        view.cause = "repeated";
      } else {
        view.status = "rejected";
        view.cause = "conflicting_revision";
        view.message = "mutex revision " + record.revision + " was re-sent with different membership";
        state.conflicted = true;
      }
      state.trail.push(view);
      declarations.push(view);
      continue;
    }

    const expectedRevision = (state.scopeRevision ?? 0) + 1;
    if (record.revision !== expectedRevision) {
      view.status = "rejected";
      view.cause = "revision";
      view.message = "mutex revision must continue from the previously valid revision";
      state.trail.push(view);
      declarations.push(view);
      continue;
    }

    const unresolved = record.members.filter(token => !tokenKnown(dealer, token));
    if (record.members.length < 2 || unresolved.length > 0) {
      view.status = "rejected";
      view.cause = record.members.length < 2 ? "group_members" : "unknown_member";
      view.message = record.members.length < 2
        ? "a mutex group needs at least two quotes"
        : "mutex member " + unresolved[0] + " is not registered to this dealer";
      state.trail.push(view);
      declarations.push(view);
      continue;
    }

    state.seenRevisions.set(record.revision, signature);
    state.scopeRevision = record.revision;
    state.scopeSource = record.source;
    state.tokens = [...record.members];
    view.cause = record.revision === 1 ? "declared" : "replaced";
    state.trail.push(view);
    declarations.push(view);
  }

  // Optional group annotation carried on the BID row itself (ninth column).
  for (const bid of annotated.slice().sort((a, b) =>
    textOrder(a.dealer, b.dealer)
    || textOrder(a.mutexGroup ?? "", b.mutexGroup ?? "")
    || a.at - b.at
    || textOrder(a.id, b.id))) {
    const groupId = bid.mutexGroup!;
    const state = stateFor(bid.dealer, groupId);
    const already = state.trail.some(view =>
      view.kind === "bid-annotation" && view.members.length === 1 && view.members[0] === bid.id
      && view.source.sha256 === bid.source.sha256 && view.source.from === bid.source.from);
    if (!already) {
      const view: MutexDeclarationView = {
        dealer: bid.dealer, group: groupId, kind: "bid-annotation", verb: "BID",
        revision: bid.revision, at: bid.at, members: [bid.id],
        status: "applied", cause: "annotated", file: bid.source.file, source: bid.source,
      };
      state.trail.push(view);
      declarations.push(view);
    }
    addToken(state, bid.id);
  }

  const baseline = allocateBids(terms, book.active);
  const baselineIndex = shareIndex(baseline);

  const resolveTokens = (state: GroupState): ActiveBid[] => {
    const resolved: ActiveBid[] = [];
    const seen = new Set<string>();
    const add = (bid: ActiveBid): void => {
      const key = bidKey(bid.dealer, bid.id);
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(bid);
      }
    };
    for (const token of state.tokens) {
      const direct = activeByBid.get(bidKey(state.dealer, token));
      if (direct) {
        add(direct);
        continue;
      }
      if (trancheKeys.has(token)) {
        for (const bid of activeByDealerTranche.get(state.dealer + "/" + token) ?? []) {
          add(bid);
        }
      }
    }
    return resolved;
  };

  const built: BuiltGroup[] = [];
  const ownerOfBid = new Map<string, string>();
  const overlappingGroups = new Set<string>();

  for (const state of [...states.values()].sort((a, b) =>
    textOrder(a.dealer, b.dealer) || textOrder(a.id, b.id))) {
    const groupKey = bidKey(state.dealer, state.id);
    const resolved = resolveTokens(state);
    const missingTokens: string[] = [];
    for (const token of state.tokens) {
      if (activeByBid.has(bidKey(state.dealer, token))) {
        continue;
      }
      if (trancheKeys.has(token) && (activeByDealerTranche.get(state.dealer + "/" + token)?.length ?? 0) > 0) {
        continue;
      }
      missingTokens.push(token);
    }
    for (const bid of resolved) {
      const bidOwnerKey = bidKey(bid.dealer, bid.id);
      const owner = ownerOfBid.get(bidOwnerKey);
      if (owner && owner !== groupKey) {
        overlappingGroups.add(groupKey);
        overlappingGroups.add(owner);
      } else {
        ownerOfBid.set(bidOwnerKey, groupKey);
      }
    }

    const viable = resolved.filter(bid =>
      (baselineIndex.byKey.get(`${bid.dealer}/${bid.tranche}/${bid.id}`)?.awarded ?? 0) > 0);
    let chosenBid: ActiveBid | null = null;
    let reason: MutexChoice["reason"] | null = null;
    if (viable.length === 1) {
      chosenBid = viable[0]!;
      reason = "sole_winner";
    } else if (viable.length > 1) {
      chosenBid = viable.slice().sort(priority)[0]!;
      reason = "priority";
    }
    built.push({ state, resolved, missingTokens, chosenBid, reason });
  }

  const vacate = new Set<string>();
  const rawReleases: MutexRelease[] = [];
  interface RawReleaseEntry {
    group: string;
    dealer: string;
    tranche: string;
    bid: string;
    revision: number;
    units: number;
  }
  const rawEntries: RawReleaseEntry[] = [];
  for (const item of built) {
    const groupKey = bidKey(item.state.dealer, item.state.id);
    if (!item.chosenBid || overlappingGroups.has(groupKey)) {
      continue;
    }
    for (const bid of item.resolved) {
      if (bid.id === item.chosenBid.id) {
        continue;
      }
      vacate.add(bidKey(bid.dealer, bid.id));
      const baselineAwarded = baselineIndex.byKey
        .get(`${bid.dealer}/${bid.tranche}/${bid.id}`)?.awarded ?? 0;
      rawEntries.push({
        group: item.state.id, dealer: item.state.dealer, tranche: bid.tranche,
        bid: bid.id, revision: bid.revision, units: baselineAwarded,
      });
    }
  }

  const retained = book.active.filter(bid => !vacate.has(bidKey(bid.dealer, bid.id)));
  const finalTranches = allocateBids(terms, retained);
  const finalIndex = shareIndex(finalTranches);

  const flows: MutexFlow[] = [];
  const flowByTranche = new Map<string, MutexFlow>();
  for (const entry of rawEntries) {
    let flow = flowByTranche.get(entry.tranche);
    if (!flow) {
      flow = {
        tranche: entry.tranche, baselineAwards: 0, finalAwards: 0,
        baselineUnsold: 0, finalUnsold: 0, releases: [], recipients: [],
      };
      flowByTranche.set(entry.tranche, flow);
      flows.push(flow);
    }
    if (entry.units > 0) {
      flow.releases.push({ group: entry.group, dealer: entry.dealer, bid: entry.bid, releasedUnits: entry.units });
    }
  }

  for (const tranche of terms.tranches) {
    const flow = flowByTranche.get(tranche.key);
    if (!flow) {
      continue;
    }
    const baselineTranche = baseline.find(row => row.tranche === tranche.key)!;
    const finalTranche = finalTranches.find(row => row.tranche === tranche.key)!;
    flow.baselineAwards = baselineTranche.awards;
    flow.finalAwards = finalTranche.awards;
    flow.baselineUnsold = baselineTranche.remaining;
    flow.finalUnsold = finalTranche.remaining;
    const baselineShares = baselineIndex.byTranche.get(tranche.key) ?? [];
    const finalByDealerBid = new Map<string, Share>();
    for (const share of finalIndex.byTranche.get(tranche.key) ?? []) {
      finalByDealerBid.set(bidKey(share.dealer, share.bid), share);
    }
    const recipients: MutexReleaseRecipient[] = [];
    for (const before of baselineShares) {
      // The vacated group members are the source of the release, not its
      // recipients; only retained candidates can receive redistributed units.
      if (vacate.has(bidKey(before.dealer, before.bid))) {
        continue;
      }
      const after = finalByDealerBid.get(bidKey(before.dealer, before.bid));
      const finalAwarded = after?.awarded ?? 0;
      if (finalAwarded !== before.awarded) {
        recipients.push({
          dealer: before.dealer, bid: before.bid, tranche: tranche.key,
          baseline: before.awarded, final: finalAwarded, added: finalAwarded - before.awarded,
        });
      }
    }
    recipients.sort((a, b) => b.added - a.added
      || textOrder(a.dealer, b.dealer) || textOrder(a.bid, b.bid));
    flow.recipients = recipients;
  }
  flows.sort((a, b) => textOrder(a.tranche, b.tranche));

  for (const entry of rawEntries) {
    if (entry.units <= 0) {
      continue;
    }
    const flow = flowByTranche.get(entry.tranche)!;
    const release: MutexRelease = {
      group: entry.group, dealer: entry.dealer, tranche: entry.tranche,
      bid: entry.bid, revision: entry.revision, releasedUnits: entry.units,
      recipients: flow.recipients,
    };
    rawReleases.push(release);
  }
  rawReleases.sort((a, b) => textOrder(a.dealer, b.dealer) || textOrder(a.group, b.group)
    || textOrder(a.tranche, b.tranche) || textOrder(a.bid, b.bid));

  const groupViews: MutexGroupView[] = [];
  for (const item of built) {
    const { state } = item;
    const groupKey = bidKey(state.dealer, state.id);
    const enforce = item.chosenBid !== null && !overlappingGroups.has(groupKey);
    const chosenBid = enforce ? item.chosenBid : null;
    const chosen: MutexChoice | null = chosenBid && item.reason
      ? {
          bid: chosenBid.id, tranche: chosenBid.tranche, revision: chosenBid.revision,
          reason: item.reason, at: chosenBid.at,
        }
      : null;
    const members: MutexMemberView[] = item.resolved.map(bid => {
      const baselineAwarded = baselineIndex.byKey
        .get(`${bid.dealer}/${bid.tranche}/${bid.id}`)?.awarded ?? 0;
      const finalAwarded = finalIndex.byKey
        .get(`${bid.dealer}/${bid.tranche}/${bid.id}`)?.awarded ?? 0;
      return {
        bid: bid.id, tranche: bid.tranche, revision: bid.revision, units: bid.units,
        rate: bid.rate, at: bid.at, source: bid.source,
        baselineAwarded, finalAwarded,
      };
    });
    const vacated = members
      .filter(member => !chosen || member.bid !== chosen.bid)
      .map(member => ({
        bid: member.bid, tranche: member.tranche, revision: member.revision,
        releasedUnits: member.baselineAwarded,
      }));
    const groupReleases = rawReleases.filter(release =>
      release.dealer === state.dealer && release.group === state.id);
    const overlap = overlappingGroups.has(bidKey(state.dealer, state.id));
    const stateView: MutexGroupView["state"] = state.conflicted || overlap
      ? "conflicted"
      : members.length > 0 ? "active" : "empty";
    groupViews.push({
      dealer: state.dealer,
      id: state.id,
      state: stateView,
      scopeRevision: state.scopeRevision,
      memberTokens: [...state.tokens],
      members,
      missingTokens: item.missingTokens,
      chosen,
      selected: chosen,
      vacated,
      releases: groupReleases,
      declarations: [...state.trail],
      source: state.scopeSource,
    });
  }

  declarations.sort((a, b) => a.at - b.at
    || textOrder(a.dealer, b.dealer) || textOrder(a.group, b.group)
    || (a.revision ?? 0) - (b.revision ?? 0)
    || textOrder(a.file, b.file) || a.source.from - b.source.from);

  const integrity = evaluateMutexIntegrity(groupViews, finalTranches);
  const settled = declarations.every(view => view.status !== "rejected");
  const report: MutexReport = {
    version: 1,
    settled,
    groups: groupViews,
    declarations,
    flows,
    releases: rawReleases,
    integrity,
  };
  return { report, tranches: finalTranches };
}

/** Convenience wrapper for callers that only need the audit report. */
export function buildMutexReport(terms: Terms, book: Book): MutexReport {
  return resolveMutex(terms, book).report;
}

/** Semantic alias for the group-resolution entry point. */
export const resolveMutexGroups = resolveMutex;
