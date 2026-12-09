import assert from "node:assert/strict";
import test from "node:test";
import { makeReview, issue, verify } from "../src/receipt/release.js";
import { evaluateMutexIntegrity } from "../src/auction/mutex.js";
import { parse } from "./fixtures.js";
import { amber, birch, cedar, bid, feed, terms } from "./fixtures.js";

const input = (label: string, dealer: string, rows: string[][], name = "Batch") =>
  parse(label, feed(label, dealer, rows, name));

const mutexRow = (group: string, revision: number, at: number, ...members: string[]): string[] =>
  ["MUTEX", group, String(revision), String(at), ...members];

/**
 * The narrative scenario from the task: Cedar files one Short and one Long
 * quote in group CG. Independent per-tenor演算 fills both (cs 30 of Short
 * edge and cl 35 of Long), while Birch and Elm are the eligible candidates
 * in the released Short tenor.
 */
function cedarConflictFiles() {
  return [
    input("mx-cedar", "Cedar", [
      mutexRow("CG", 1, 100, "cs", "cl"),
      bid("cs", 1, "Short", 45, 65, 100),
      bid("cl", 1, "Long", 35, 80, 100),
    ], "MX"),
    input("mx-birch", "Birch", [bid("b", 1, "Short", 45, 65, 86)]),
    input("mx-amber", "Amber", [
      bid("a", 1, "Short", 40, 50, 80),
      bid("tail", 1, "Long", 12, 90, 100),
    ]),
    input("mx-elm", "Elm", [bid("e", 1, "Short", 10, 70, 95)]),
  ];
}

test("mutex group keeps one tenor and releases the vacated quota to the correct candidates", () => {
  const view = makeReview(terms, cedarConflictFiles());
  assert.equal(view.ready, true);

  assert.equal(view.mutex.version, 1);
  assert.equal(view.mutex.groups.length, 1);
  const group = view.mutex.groups[0]!;
  assert.equal(group.dealer, "Cedar");
  assert.equal(group.id, "CG");
  assert.equal(group.state, "active");
  assert.equal(group.scopeRevision, 1);
  assert.deepEqual(group.memberTokens, ["cs", "cl"]);

  // Standalone reference: both group members won in their own tenors.
  const byBid = new Map(group.members.map(member => [member.bid, member]));
  assert.equal(byBid.get("cs")!.baselineAwarded, 30);
  assert.equal(byBid.get("cl")!.baselineAwarded, 35);

  // Equal event time and dealer => the house bid-id order picks "cl" (Long).
  assert.deepEqual(group.chosen, {
    bid: "cl", tranche: "Long", revision: 1, reason: "priority", at: 100,
  });
  assert.deepEqual(group.vacated.map(row => [row.bid, row.tranche, row.releasedUnits]),
    [["cs", "Short", 30]]);
  assert.equal(byBid.get("cl")!.finalAwarded, 35);
  assert.equal(byBid.get("cs")!.finalAwarded, 0);

  // Final per-tenor results: Short is re-run without cs and redistributes.
  const [long, short] = view.tranches;
  assert.deepEqual([long.tranche, long.awards, long.remaining, long.cutoff, long.status],
    ["Long", 40, 0, 90, "filled"]);
  assert.deepEqual([short.tranche, short.awards, short.remaining, short.cutoff, short.status],
    ["Short", 95, 5, 70, "underfilled"]);
  assert.deepEqual(short.levels.map(level => level.order.map(row => [row.bid, row.awarded, row.stage])),
    [
      [["a", 40, "full"]],
      [["b", 45, "full"]],
      [["e", 10, "full"]],
    ]);

  // Cedar appears on the final list exactly once, in Long.
  const cedarLines = view.settlement.lines.filter(line => line.dealer === "Cedar");
  assert.deepEqual(cedarLines.map(line => [line.bid, line.tranche, line.awarded]),
    [["cl", "Long", 35]]);
  assert.deepEqual(view.settlement.dealers.find(row => row.dealer === "Cedar")!.awardsByTranche,
    [{ tranche: "Long", units: 35 }]);

  // Release audit: the Short flow names the source and every recipient delta.
  const flow = view.mutex.flows.find(row => row.tranche === "Short")!;
  assert.deepEqual(flow.releases, [{ group: "CG", dealer: "Cedar", bid: "cs", releasedUnits: 30 }]);
  assert.deepEqual(flow.recipients.map(row => [row.dealer, row.bid, row.baseline, row.final, row.added]),
    [
      ["Birch", "b", 30, 45, 15],
      ["Elm", "e", 0, 10, 10],
    ]);
  assert.equal(flow.baselineAwards, 100);
  assert.equal(flow.finalAwards, 95);
  assert.equal(flow.baselineUnsold, 0);
  assert.equal(flow.finalUnsold, 5);
  assert.deepEqual(view.mutex.releases.map(row => [row.group, row.tranche, row.bid, row.releasedUnits]),
    [["CG", "Short", "cs", 30]]);

  // The desk-facing integrity check proves no group occupies two tenors.
  assert.deepEqual(view.mutex.integrity, {
    ok: true, groupsChecked: 1, linesChecked: 5, violations: [],
  });
  assert.deepEqual(evaluateMutexIntegrity(view.mutex.groups, view.tranches), view.mutex.integrity);

  // Order independence and width-independent stable replay are preserved.
  assert.deepEqual(makeReview(terms, cedarConflictFiles().reverse()), view);
  const receipt = issue(view);
  assert.deepEqual(verify(view, receipt), { valid: true, differences: [] });
  assert.equal(receipt.mutex.groups.length, 1);
  assert.equal(receipt.mutexGroups[0]!.id, "CG");
});

test("a sole baseline winner is kept without priority adjudication", () => {
  const view = makeReview(terms, [
    input("s1", "Cedar", [
      mutexRow("CG", 1, 100, "cs", "cl"),
      bid("cs", 1, "Short", 10, 95, 100),
      bid("cl", 1, "Long", 35, 80, 100),
    ], "MX"),
    // Birch exhausts the Short supply at rate 65, so Cedar's high-rate cs is
    // a baseline loser while cl wins Long on its own.
    input("s-birch", "Birch", [bid("b", 1, "Short", 100, 65, 86)]),
  ]);
  const group = view.mutex.groups[0]!;
  const cs = group.members.find(member => member.bid === "cs")!;
  const cl = group.members.find(member => member.bid === "cl")!;
  assert.equal(cs.baselineAwarded, 0);
  assert.equal(cl.baselineAwarded, 35);
  assert.equal(group.chosen!.bid, "cl");
  assert.equal(group.chosen!.reason, "sole_winner");
  const long = view.tranches.find(tranche => tranche.tranche === "Long")!;
  assert.equal(long.awards, 35);
  assert.deepEqual(view.settlement.lines.filter(line => line.dealer === "Cedar")
    .map(line => [line.bid, line.tranche, line.awarded]), [["cl", "Long", 35]]);
  assert.equal(view.mutex.integrity.ok, true);
});

test("the same declaration re-uploaded in separate files stays one group", () => {
  const files = [
    input("dup-cedar", "Cedar", [
      mutexRow("CG", 1, 100, "cs", "cl"),
      bid("cs", 1, "Short", 45, 65, 100),
      bid("cl", 1, "Long", 35, 80, 100),
    ], "MX"),
    input("dup-mirror", "Cedar", [mutexRow("CG", 1, 100, "cs", "cl")], "MIRROR"),
  ];
  const view = makeReview(terms, files);
  const groups = view.mutex.groups.filter(group => group.dealer === "Cedar" && group.id === "CG");
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.declarations.length, 2);
  assert.deepEqual(groups[0]!.declarations.map(row => [row.file, row.status, row.cause]), [
    ["dup-cedar", "applied", "declared"],
    ["dup-mirror", "duplicate", "repeated"],
  ]);
  assert.deepEqual(view.mutex.declarations.map(row => row.status), ["applied", "duplicate"]);
  // The duplicate file is a fully accepted envelope carrying the same claim.
  assert.deepEqual(view.book.envelopes.map(row => [row.file, row.state]), [
    ["dup-cedar", "accepted"],
    ["dup-mirror", "accepted"],
  ]);
  assert.equal(view.ready, true);
  assert.equal(view.mutex.integrity.ok, true);
});

test("an incomplete replacement declaration keeps the previous valid scope", () => {
  const happy = makeReview(terms, cedarConflictFiles());
  const withBadReplacement = [
    ...cedarConflictFiles(),
    input("mx-repl", "Cedar", [mutexRow("CG", 2, 120, "cs", "ghost")], "REPL"),
  ];
  const view = makeReview(terms, withBadReplacement);
  assert.equal(view.ready, true);
  assert.equal(view.mutex.settled, false);
  const group = view.mutex.groups[0]!;
  assert.equal(group.scopeRevision, 1);
  assert.deepEqual(group.memberTokens, ["cs", "cl"]);
  const replacement = view.mutex.declarations.find(row => row.revision === 2)!;
  assert.equal(replacement.status, "rejected");
  assert.equal(replacement.cause, "unknown_member");
  assert.match(replacement.message ?? "", /ghost/);
  // Allocation is exactly the retained-scope result, never a partial release.
  assert.deepEqual(view.tranches.map(tranche => [tranche.tranche, tranche.awards, tranche.cutoff]),
    happy.tranches.map(tranche => [tranche.tranche, tranche.awards, tranche.cutoff]));
  assert.deepEqual(view.settlement.lines.map(line => [line.dealer, line.bid, line.awarded]),
    happy.settlement.lines.map(line => [line.dealer, line.bid, line.awarded]));
  assert.equal(view.mutex.groups[0]!.chosen!.bid, "cl");
  assert.equal(view.mutex.integrity.ok, true);
});

test("a revision gap or conflicting re-send does not replace the valid scope", () => {
  const files = [
    input("rev-base", "Cedar", [
      mutexRow("CG", 1, 100, "cs", "cl"),
      bid("cs", 1, "Short", 45, 65, 100),
      bid("cl", 1, "Long", 35, 80, 100),
    ], "MX"),
    input("rev-gap", "Cedar", [mutexRow("CG", 3, 130, "cs", "cl", "tail")], "GAP"),
    input("rev-clash", "Cedar", [mutexRow("CG", 1, 100, "cs", "other")], "CLASH"),
  ];
  const view = makeReview(terms, files);
  const causes = view.mutex.declarations
    .filter(row => row.group === "CG")
    .map(row => [row.revision, row.status, row.cause]);
  assert.deepEqual(causes, [
    [1, "applied", "declared"],
    [1, "rejected", "conflicting_revision"],
    [3, "rejected", "revision"],
  ]);
  const group = view.mutex.groups[0]!;
  assert.equal(group.scopeRevision, 1);
  assert.deepEqual(group.memberTokens, ["cs", "cl"]);
  // The conflicting same-revision file also names an unknown bid, but the
  // revision clash is detected first and the old scope survives.
  assert.equal(view.mutex.integrity.ok, true);
});

test("a malformed mutex row is an envelope fault and blocks issuance like other bad rows", () => {
  const bad = makeReview(terms, [input("mx-bad", "Cedar", [["MUTEX", "CG"]], "BAD")]);
  assert.equal(bad.ready, false);
  assert.ok(bad.diagnostics[0]!.faults.some(fault => fault.code === "operation"));
  assert.throws(() => issue(bad), /incomplete/);
  assert.deepEqual(verify(bad, {}), { valid: false, differences: ["source_not_ready"] });
});

test("old tapes without any mutex declaration follow the original per-tenor rules exactly", () => {
  const ordinary = () => [input("a", "Amber", amber), input("b", "Birch", birch), input("c", "Cedar", cedar)];
  const view = makeReview(terms, ordinary());
  assert.deepEqual(view.mutex.groups, []);
  assert.deepEqual(view.mutex.declarations, []);
  assert.deepEqual(view.mutex.flows, []);
  assert.deepEqual(view.mutex.releases, []);
  assert.equal(view.mutex.integrity.ok, true);
  assert.deepEqual(view.tranches.map(t => [t.tranche, t.demand, t.awards, t.remaining, t.cutoff]),
    [
      ["Long", 12, 12, 28, 90],
      ["Short", 130, 100, 0, 65],
    ]);
  assert.deepEqual(verify(view, issue(view)), { valid: true, differences: [] });
});

test("membership-shaped mutex rows and tranche-token shorthand resolve the same group", () => {
  const view = makeReview(terms, [
    input("ms-cedar", "Cedar", [
      ["MUTEX", "MG", "cs2", "100", "组内互斥备注"],
      bid("cs2", 1, "Short", 40, 60, 100),
      ["MUTEX", "MG", "cl2", "101", ""],
      bid("cl2", 1, "Long", 30, 80, 101),
    ], "MS"),
    input("ms-birch", "Birch", [bid("b", 1, "Short", 45, 65, 86)]),
  ]);
  const group = view.mutex.groups[0]!;
  assert.equal(group.declarations.length, 2);
  assert.deepEqual(group.declarations.map(row => row.kind), ["membership", "membership"]);
  // cs2 at 100 is earlier than cl2 at 101 => cs2 kept; Long is released.
  assert.equal(group.chosen!.bid, "cs2");
  assert.equal(group.chosen!.reason, "priority");
  const longFlow = view.mutex.flows.find(flow => flow.tranche === "Long")!;
  assert.deepEqual(longFlow.releases, [
    { group: "MG", dealer: "Cedar", bid: "cl2", releasedUnits: 30 },
  ]);
  assert.equal(view.tranches.find(t => t.tranche === "Long")!.status, "none");
  assert.equal(view.settlement.lines.some(line => line.bid === "cl2"), false);
  assert.deepEqual(view.settlement.lines.filter(line => line.dealer === "Cedar")
    .map(line => [line.bid, line.tranche, line.awarded]), [["cs2", "Short", 40]]);
  assert.equal(view.mutex.integrity.ok, true);
});

test("a group annotation carried on the BID row itself forms the group", () => {
  const view = makeReview(terms, [
    input("an-amber", "Amber", [
      ["BID", "agS", "1", "Short", "30", "55", "70", "", "AG"],
      ["BID", "agL", "1", "Long", "20", "80", "70", "", "AG"],
    ]),
    input("an-birch", "Birch", [bid("b", 1, "Short", 45, 65, 86)]),
  ]);
  const group = view.mutex.groups.find(row => row.id === "AG")!;
  assert.ok(group);
  assert.equal(group.declarations.every(row => row.kind === "bid-annotation"), true);
  assert.equal(group.chosen!.bid, "agL"); // same time/dealer, id order
  assert.deepEqual(view.settlement.lines.filter(line => line.dealer === "Amber")
    .map(line => [line.bid, line.tranche, line.awarded]), [["agL", "Long", 20]]);
  assert.equal(view.mutex.integrity.ok, true);
});

test("tranche-key tokens resolve to the dealer's active quote in each tenor", () => {
  const files = [
    input("tt-cedar", "Cedar", [
      ["MUTEX", "GT", "1", "100", "Short", "Long"],
      bid("cs", 1, "Short", 45, 65, 100),
      bid("cl", 1, "Long", 35, 80, 100),
    ], "TT"),
    input("tt-birch", "Birch", [bid("b", 1, "Short", 45, 65, 86)]),
    input("tt-amber", "Amber", [bid("a", 1, "Short", 40, 50, 80)]),
    input("tt-elm", "Elm", [bid("e", 1, "Short", 10, 70, 95)]),
  ];
  const view = makeReview(terms, files);
  const group = view.mutex.groups.find(row => row.id === "GT")!;
  assert.ok(group);
  assert.deepEqual(group.memberTokens, ["Short", "Long"]);
  assert.deepEqual(group.members.map(member => member.bid), ["cs", "cl"]);
  assert.deepEqual(group.missingTokens, []);
  assert.equal(group.chosen!.bid, "cl");
  assert.deepEqual(view.tranches.find(t => t.tranche === "Short")!
    .levels.flatMap(level => level.order.map(row => [row.bid, row.awarded])),
    [["a", 40], ["b", 45], ["e", 10]]);
  assert.equal(view.mutex.integrity.ok, true);
});

test("normalized verb aliases and bare member lists decode, and report aliases are stable", () => {
  const view = makeReview(terms, [
    input("al-cedar", "Cedar", [
      ["MUTEX_GROUP", "GX", "gS", "gL"],
      bid("gS", 1, "Short", 12, 55, 90),
      bid("gL", 1, "Long", 18, 82, 90),
    ], "AL"),
  ]);
  const group = view.mutex.groups.find(row => row.id === "GX")!;
  assert.ok(group);
  assert.equal(group.declarations[0]!.verb, "MUTEX_GROUP");
  assert.deepEqual(group.memberTokens, ["gS", "gL"]);
  assert.equal(group.chosen!.bid, "gL"); // equal time/dealer, id order
  assert.equal(group.selected, group.chosen);
  assert.equal(view.mutexes, view.mutex);
  assert.equal(view.mutexGroups, view.mutex.groups);
  assert.equal(view.groups, view.mutex.groups);
  assert.equal(view.mutex.integrity.ok, true);
  assert.deepEqual(makeReview(terms, [
    input("al-cedar2", "Cedar", [
      ["mutex_group", "GX", "gS", "gL"],
      bid("gS", 1, "Short", 12, 55, 90),
      bid("gL", 1, "Long", 18, 82, 90),
    ], "AL2"),
  ]).mutex.groups.map(row => row.id), ["GX"]);
});

test("integrity evaluator reports a group that somehow occupies two tenors", () => {
  const ok = evaluateMutexIntegrity([], []);
  assert.deepEqual(ok, { ok: true, groupsChecked: 0, linesChecked: 0, violations: [] });
  const violation = evaluateMutexIntegrity([
    {
      dealer: "Cedar", id: "CG", state: "active", scopeRevision: 1, memberTokens: ["cs", "cl"],
      members: [
        { bid: "cs", tranche: "Short", revision: 1, units: 45, rate: 65, at: 100,
          source: { file: "f", from: 0, to: 1, sha256: "x" }, baselineAwarded: 30, finalAwarded: 30 },
        { bid: "cl", tranche: "Long", revision: 1, units: 35, rate: 80, at: 100,
          source: { file: "f", from: 2, to: 3, sha256: "y" }, baselineAwarded: 35, finalAwarded: 35 },
      ],
      missingTokens: [], chosen: null, selected: null, vacated: [], releases: [], declarations: [], source: null,
    },
  ], []);
  assert.equal(violation.ok, false);
  assert.deepEqual(violation.violations.map(v => [v.group, v.tranches]), [["CG", ["Long", "Short"]]]);
});
