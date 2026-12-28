import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import worker from '../src/index.ts';

test('a delayed saved list stays hidden after sign-out', async () => {
  const html = await (await worker.fetch(new Request('https://local.invalid/'), {})).text();
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes('/api/pastes'))[1];
  const element = () => ({ style: {}, addEventListener() {}, appendChild() {}, replaceChildren() {} });
  const nodes = Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(m => [m[1], element()]));
  let visible = false, signedIn = true;
  nodes.savedPanel.classList = { add() { visible = true; }, remove() { visible = false; } };
  const document = { getElementById: id => nodes[id], createElement: element };
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  const fetch = async path => {
    if (path === '/api/pastes') { started.resolve(); return delayed.promise; }
    if (path === '/auth/logout') signedIn = false;
    return Response.json({ signedIn, email: signedIn ? 'me@example.com' : null });
  };
  runInNewContext(script, { document, window: {}, fetch });
  await started.promise;
  await nodes.logout.onclick();
  assert.equal(nodes.authSignedOut.style.display, 'block');
  delayed.resolve(Response.json({ pastes: [{ id: 'private-note', preview: 'Personal notes' }] }));
  await new Promise(setImmediate);
  assert.equal(visible, false, 'signed-out visitors must not see saved links');
});

test('at 390px only the visible side of the Account overlay is interactive', async () => {
  const html = await (await worker.fetch(new Request('https://local.invalid/'), {})).text();
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes('sidebarResizer'))[1];
  const document = new EventTarget();
  function element() {
    const classes = new Set();
    return Object.assign(new EventTarget(), {
      inert: false, style: { setProperty() {} },
      classList: {
        toggle: (key, on) => on ? classes.add(key) : classes.delete(key),
        remove: key => classes.delete(key), contains: key => classes.has(key),
      },
      setAttribute(key, value) { this[key] = String(value); },
      removeAttribute(key) { delete this[key]; },
      focus() { document.activeElement = this; },
    });
  }
  const nodes = Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(m => [m[1], element()]));
  const header = element(), main = element();
  document.getElementById = id => nodes[id];
  document.querySelectorAll = selector => {
    assert.equal(selector, '.top-bar, .main-area');
    return [header, main];
  };
  const media = new EventTarget();
  const window = { matchMedia(query) {
    media.matches = 390 <= Number(query.match(/max-width: (\d+)px/)[1]);
    return media;
  } };
  runInNewContext(script, { document, window });
  const { accountSidebar: panel, headerAccountBtn: open, sidebarCollapse: close } = nodes;
  assert.equal(panel.inert, true, 'closed Account controls must be out of the tab order and accessibility tree');
  assert.equal(open['aria-expanded'], 'false');
  open.focus();
  open.dispatchEvent(new Event('click'));
  assert.deepEqual([panel.inert, header.inert, main.inert], [false, true, true]);
  assert.equal(open['aria-expanded'], 'true');
  assert.equal(panel.role, 'dialog');
  assert.equal(panel['aria-modal'], 'true');
  assert.equal(document.activeElement, close);
  document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  assert.deepEqual([panel.inert, header.inert, main.inert], [true, false, false]);
  assert.equal(open['aria-expanded'], 'false');
  assert.equal(document.activeElement, open);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  assert.equal(panel.inert, false);
  assert.equal(panel['aria-modal'], undefined);
});
