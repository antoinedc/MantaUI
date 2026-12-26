// The whole engine suite again, on the box's real store (store.mjs) over in-memory files, assertions unchanged.
// After every landed save, what "disk" reads back must equal the state that was saved (testWorld.mjs).
process.env.HANDOFF_TEST_STORE = "files";

await import("./engine.cancelHeld.test.mjs");
await import("./engine.cold.test.mjs");
await import("./engine.dismissMode.test.mjs");
await import("./engine.jobs.test.mjs");
await import("./engine.maintenance.test.mjs");
await import("./engine.openCards.test.mjs");
await import("./engine.persist.test.mjs");
await import("./engine.planned.test.mjs");
await import("./engine.recovery.test.mjs");
await import("./engine.relay.test.mjs");
await import("./engine.resend.test.mjs");
await import("./engine.run.test.mjs");
await import("./engine.subagent.test.mjs");
await import("./engine.switch.test.mjs");
await import("./engine.test.mjs");
await import("./engine.triggers.test.mjs");
await import("./engine.writing.test.mjs");
