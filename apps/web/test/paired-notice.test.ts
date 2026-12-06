import { expect, test } from "bun:test";
import { PairedNotice, type PairedRow } from "../src/ui/notices/paired-notice";

/** A notice host that records what is on screen. */
function mount() {
  const shown: string[] = [];
  const notice = new PairedNotice({
    show: (message) => {
      shown.push(message);
      return {
        dismiss: () => {
          const at = shown.indexOf(message);
          if (at >= 0) shown.splice(at, 1);
        },
      };
    },
  });
  return { notice, shown };
}

const MESSAGE = "Paired desk. Its sessions appear when it reports in.";
const syncing: PairedRow = { machineId: "desk", syncing: true };
const live: PairedRow = { machineId: "desk" };

test("the Paired message goes when the machine's first live list arrives", () => {
  const { notice, shown } = mount();
  notice.show("desk", MESSAGE, []);
  expect(shown).toEqual([MESSAGE]);

  // The machine shows up in the tree, waiting for its snapshot.
  notice.settle([syncing]);
  expect(shown).toEqual([MESSAGE]);
  // Another machine's list changes nothing.
  notice.settle([syncing, { machineId: "laptop" }]);
  expect(shown).toEqual([MESSAGE]);

  notice.settle([live]);
  expect(shown).toEqual([]);
});

test("a cached or offline row is not the machine reporting in", () => {
  const { notice, shown } = mount();
  notice.show("desk", MESSAGE, [syncing]);
  notice.settle([{ machineId: "desk", stale: true }]);
  notice.settle([{ machineId: "desk", offline: true }]);
  notice.settle([{ machineId: "desk", unpaired: true }]);
  expect(shown).toEqual([MESSAGE]);
  notice.settle([live]);
  expect(shown).toEqual([]);
});

test("opening a session ends the Paired message", () => {
  const { notice, shown } = mount();
  notice.show("desk", MESSAGE, [syncing]);
  notice.dismiss();
  expect(shown).toEqual([]);
  // Nothing is left to dismiss twice.
  notice.dismiss();
  notice.settle([live]);
  expect(shown).toEqual([]);
});

test("a machine that already reported when it was paired leaves the message to its own timer", () => {
  const { notice, shown } = mount();
  notice.show("desk", MESSAGE, [live]);
  notice.settle([live]);
  expect(shown).toEqual([MESSAGE]);
  notice.dismiss();
  expect(shown).toEqual([]);
});

test("a second pairing replaces the first message", () => {
  const { notice, shown } = mount();
  notice.show("desk", MESSAGE, [syncing]);
  notice.show("laptop", "Paired laptop.", [
    { machineId: "laptop", syncing: true },
  ]);
  expect(shown).toEqual(["Paired laptop."]);
  // The first machine's list no longer decides anything.
  notice.settle([live, { machineId: "laptop", syncing: true }]);
  expect(shown).toEqual(["Paired laptop."]);
  notice.settle([live, { machineId: "laptop" }]);
  expect(shown).toEqual([]);
});
