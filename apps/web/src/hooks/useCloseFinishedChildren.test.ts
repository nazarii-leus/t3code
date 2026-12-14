import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  options: undefined as unknown,
  resolve: undefined as undefined | ((count: number) => void),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("react", () => ({ useState: (value: unknown) => [value, () => {}] }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => true } }));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: {
    closableChildrenCount: () => null,
    closeFinishedChildrenSupportedAtom: () => null,
    closeFinishedChildren: { permissionAtom: () => null },
  },
}));
vi.mock("../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (_family: unknown, options: unknown) => {
    state.options = options;
    return () =>
      new Promise((resolve) => {
        state.resolve = (count) => resolve({ _tag: "Success", value: { count } });
      });
  },
}));

const { useCloseFinishedChildrenActions } = await import("./useCloseFinishedChildren");

const ref = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("parent") };

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("reads a fresh count for a menu, and drops the menu once the user moves on", async () => {
  const { countForMenu } = useCloseFinishedChildrenActions();
  expect(state.options).toMatchObject({ refresh: true });

  const shown = countForMenu(ref);
  state.resolve?.(2);
  expect(await shown).toBe(2);

  for (const type of ["pointerdown", "keydown", "blur"]) {
    const superseded = countForMenu(ref);
    window.dispatchEvent(new Event(type));
    state.resolve?.(2);
    expect(await superseded, type).toBeNull();
  }

  // A key held since before the menu was asked for repeats; that is not moving on.
  const held = countForMenu(ref);
  window.dispatchEvent(Object.assign(new Event("keydown"), { repeat: true }));
  state.resolve?.(1);
  expect(await held).toBe(1);
});
