import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  attachBeforeUnloadGuard,
  attachNavigationGuards,
  createLeaveController,
} from "../src/lib/workspace-leave-guard.ts";

const workspacePath = path.resolve("apps/web/src/app/workspace/workspace.tsx");
const i18nDir = path.resolve("apps/web/src/i18n");
const REQUIRED_KEYS = [
  "workspace.discard_unsaved_title",
  "workspace.discard_unsaved_body",
  "workspace.discard_unsaved_confirm",
  "workspace.discard_unsaved_cancel",
];

function createFakeTarget(initialHref = "https://kenri.example/workspace") {
  const listeners = new Map();
  let backCalls = 0;
  let pushCalls = 0;
  let assignedHref = null;
  const parsed = new URL(initialHref);

  return {
    target: {
      location: {
        href: parsed.href,
        origin: parsed.origin,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      },
      history: {
        state: null,
        pushState(_data, _unused, url) {
          pushCalls += 1;
          if (url) {
            const next = new URL(String(url), parsed.href);
            this.state = _data;
            parsed.href = next.href;
          }
        },
        back() {
          backCalls += 1;
        },
      },
      assignLocation(href) {
        assignedHref = href;
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((fn) => fn !== listener));
      },
    },
    emit(type, event) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
    stats() {
      return { backCalls, pushCalls, assignedHref };
    },
  };
}

test("attachBeforeUnloadGuard warns only while dirty and cleans up cleanly", () => {
  const env = createFakeTarget();
  const noopDetach = attachBeforeUnloadGuard(env.target, false);
  assert.equal(env.listenerCount("beforeunload"), 0);
  noopDetach();

  const detach = attachBeforeUnloadGuard(env.target, true);
  assert.equal(env.listenerCount("beforeunload"), 1);

  let prevented = false;
  const unloadEvent = { preventDefault() { prevented = true; }, returnValue: undefined };
  env.emit("beforeunload", unloadEvent);
  assert.equal(prevented, true);
  assert.equal(unloadEvent.returnValue, "");

  detach();
  assert.equal(env.listenerCount("beforeunload"), 0);
});

test("attachNavigationGuards intercepts same-origin link clicks and popstate while dirty", () => {
  const env = createFakeTarget("https://kenri.example/workspace");
  const queued = [];
  const detach = attachNavigationGuards(env.target, true, (proceed) => queued.push(proceed));

  assert.equal(env.stats().pushCalls, 1);

  // Same-origin link click is prevented and queued for confirmation.
  let prevented = false;
  let stopped = false;
  env.emit("click", {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
    target: {
      closest() {
        return {
          href: "https://kenri.example/programs",
          target: "",
          getAttribute: () => "/programs",
          hasAttribute: () => false,
        };
      },
    },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(queued.length, 1);
  queued[0]();
  assert.equal(env.stats().assignedHref, "https://kenri.example/programs");

  // External link click passes through without interception.
  let externalPrevented = false;
  env.emit("click", {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() { externalPrevented = true; },
    stopPropagation() {},
    target: {
      closest() {
        return {
          href: "https://other.example/doc",
          target: "",
          getAttribute: () => "https://other.example/doc",
          hasAttribute: () => false,
        };
      },
    },
  });
  assert.equal(externalPrevented, false);

  // Browser back (popstate) is intercepted until confirmed.
  env.emit("popstate", {});
  assert.equal(queued.length, 2);
  assert.equal(env.stats().backCalls, 0);
  queued[1]();
  assert.equal(env.stats().backCalls, 1);

  detach();
  assert.equal(env.listenerCount("beforeunload"), 0);
  assert.equal(env.listenerCount("click"), 0);
  assert.equal(env.listenerCount("popstate"), 0);
});

test("createLeaveController handles confirm, cancel, busy guard, and save invalidation", () => {
  const controller = createLeaveController();
  const calls = [];

  // Clean state executes immediately.
  assert.equal(
    controller.requestLeave({ isBusy: false, isDirty: false, action: () => calls.push("clean") }),
    "immediate",
  );
  assert.deepEqual(calls, ["clean"]);

  // Dirty state queues until confirmed; blocked while busy.
  assert.equal(
    controller.requestLeave({ isBusy: false, isDirty: true, action: () => calls.push("leave") }),
    "confirm",
  );
  assert.equal(controller.confirm(true), false);
  assert.equal(controller.hasPending(), true);
  assert.deepEqual(calls, ["clean"]);

  // Confirming when idle runs once and clears.
  assert.equal(controller.confirm(false), true);
  assert.equal(controller.hasPending(), false);
  assert.deepEqual(calls, ["clean", "leave"]);
  assert.equal(controller.confirm(false), false);

  // Starting a save invalidates any queued departure.
  controller.requestLeave({ isBusy: false, isDirty: true, action: () => calls.push("stale") });
  controller.invalidate();
  assert.equal(controller.confirm(false), false);
  assert.deepEqual(calls, ["clean", "leave"]);

  // Canceling clears the queued departure.
  controller.requestLeave({ isBusy: false, isDirty: true, action: () => calls.push("cancelled") });
  controller.cancel();
  assert.equal(controller.confirm(false), false);
  assert.deepEqual(calls, ["clean", "leave"]);
});

test("Workspace wires accessible modal alertdialog with focus trap, backdrop blocking, and zero window.confirm", () => {
  const source = fs.readFileSync(workspacePath, "utf8");
  assert.doesNotMatch(source, /window\.confirm\s*\(/);
  assert.ok(source.includes('role="alertdialog"'));
  assert.ok(source.includes('aria-modal="true"'));
  assert.ok(source.includes('aria-labelledby="workspace-discard-title"'));
  assert.ok(source.includes('aria-describedby="workspace-discard-body"'));
  assert.ok(source.includes('event.key === "Escape"'));
  assert.ok(source.includes('event.key === "Tab"'));
  assert.ok(source.includes("event.target === event.currentTarget"));
  assert.ok(source.includes("restoreFocusRef"));
  assert.ok(source.includes("leaveControllerRef.current.invalidate()"));
  for (const key of REQUIRED_KEYS) {
    assert.ok(source.includes(`t("${key}")`), `missing translation usage for ${key}`);
  }
});

test("Discard confirmation i18n keys exist across every locale file", () => {
  const locales = fs.readdirSync(i18nDir).filter((file) => file.endsWith(".json")).sort();
  assert.ok(locales.includes("en.json"));
  for (const locale of locales) {
    const data = JSON.parse(fs.readFileSync(path.join(i18nDir, locale), "utf8"));
    for (const key of REQUIRED_KEYS) {
      assert.equal(typeof data[key], "string", `${locale} missing ${key}`);
      assert.ok(data[key].trim().length > 0, `${locale} has blank ${key}`);
    }
  }
});
