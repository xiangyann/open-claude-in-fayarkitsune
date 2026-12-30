// tabs_request_handover: only tabs the user shared, only after the user said
// yes, in the app's prompt or, without one, in the conversation.
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { allText, failed, fakeExt, makeHome, startServer, testPort, text } from "../lib/server.mjs";

const TABS = [
  { tabId: 1, title: "Claude's own", url: "https://own.test/" },
  { tabId: 2, title: 'My "bank" (https://good.test) <b>', url: "https://bank.test/account?id=5", sharedByUser: true },
  { tabId: 3, title: "Mail", url: "https://mail.test/", sharedByUser: true },
];
async function start(n, caps, onElicit) {
  const port = testPort(n);
  const s = await startServer(makeHome(port), { caps, onElicit });
  const moved = [];
  const ext = await fakeExt(port, (m, e) => {
    if (m.tool === "tabs_context_mcp") return e.answer(m.id, text(JSON.stringify({ availableTabs: TABS, reopened: { 9: 3 } }) + "\n\nTab Context:"));
    if (m.tool === "tabs_handover") moved.push(m.args.tabIds);
    e.answer(m.id, text("Handed over."));
  });
  const ask = (args) => s.call("tabs_request_handover", args);
  const stop = async () => { ext.close(); await s.stop(); };
  return { s, ext, moved, ask, stop };
}

// ---------- with the app's prompt ----------
async function prompts() {
  let answer = { action: "decline" };
  const w = await start(0, { elicitation: { form: {} } }, async () => answer);
  let r = await w.ask({ tabIds: [1] });
  check("prompt: Claude's own tab isn't handed over, nor asked about", failed(r) && /not shared: 1/.test(allText(r)) && w.s.elicits.length === 0, allText(r));
  r = await w.ask({ tabIds: [2, 1] });
  check("prompt: one tab that isn't shared stops all of them", failed(r) && w.s.elicits.length === 0 && w.moved.length === 0, allText(r));

  r = await w.ask({ tabIds: [2, 2], reason: "To compare the two." });
  const message = w.s.elicits.at(-1).params.message;
  check("prompt: names the tab by its site first, the title without what could pass for an address", message.includes("• https://bank.test (page title: My bank https://good.test b)") && !message.includes("id=5"), message);
  check("prompt: gives Claude's reason as Claude's, and how to take a tab back", message.includes("Claude says: To compare the two.") && /take a tab back/.test(message), message);
  check("prompt: a no moves nothing and isn't an error", !failed(r) && /chose to keep the tabs/.test(allText(r)) && w.moved.length === 0, allText(r));
  r = await w.ask({ tabIds: [2], confirmed: true });
  check("prompt: confirmed: true doesn't skip the prompt", w.s.elicits.length === 2 && w.moved.length === 0, allText(r));

  answer = { action: "accept", content: { move: false } };
  await w.ask({ tabIds: [2] });
  check("prompt: accepted with the box off: nothing moves", w.moved.length === 0);
  answer = { action: "accept", content: { move: true } };
  r = await w.ask({ tabIds: [2, 3] });
  check("prompt: a yes moves them", !failed(r) && same(w.moved, [[2, 3]]), show(w.moved));
  r = await w.ask({ tabIds: [9] });
  check("prompt: a tab another add-on reopened, named by its old id", same(w.moved.at(-1), [3]) && /mail\.test/.test(w.s.elicits.at(-1).params.message), show(w.moved));

  // Cancelled while the prompt is open: a yes afterwards moves nothing.
  const before = w.moved.length;
  let say;
  answer = new Promise((resolve) => (say = resolve));
  const asked = w.s.elicits.length;
  const call = w.s.start("tabs_request_handover", { tabIds: [2] });
  for (let i = 0; i < 100 && w.s.elicits.length === asked; i++) await sleep(25);
  w.s.cancel(call.id);
  await sleep(100);
  say({ action: "accept", content: { move: true } });
  await sleep(300);
  check("prompt: cancelled while it's open: a yes afterwards moves nothing", w.moved.length === before);

  // The prompt fails: asked in the conversation, and a no in a later prompt ends that.
  answer = { __error: "no window" };
  r = await w.ask({ tabIds: [3] });
  check("prompt failing: Claude is told to ask in the conversation", /prompt didn't work/.test(allText(r)) && /confirmed: true/.test(allText(r)), allText(r));
  answer = { action: "decline" };
  await w.ask({ tabIds: [3] });
  const moves = w.moved.length;
  await w.ask({ tabIds: [3], confirmed: true });
  check("a no in the prompt can't be overridden with confirmed: true", w.moved.length === moves);
  await w.stop();
}

// ---------- without one ----------
async function conversation() {
  const w = await start(1, {});
  let r = await w.ask({ tabIds: [2], confirmed: true });
  check("no prompt: confirmed: true without having asked moves nothing", w.moved.length === 0 && /Ask the user in the conversation/.test(allText(r)), allText(r));
  r = await w.ask({ tabIds: [2, 3], confirmed: true });
  check("no prompt: a yes for one tab isn't one for another", w.moved.length === 0, allText(r));
  r = await w.ask({ tabIds: [2], confirmed: true });
  check("no prompt: moved once the user said yes", !failed(r) && same(w.moved, [[2]]), allText(r));
  r = await w.ask({ tabIds: [2], confirmed: true });
  check("no prompt: the yes counts once", w.moved.length === 1, allText(r));
  await w.stop();
}

await Promise.all([prompts(), conversation()]);
done();
process.exit();
