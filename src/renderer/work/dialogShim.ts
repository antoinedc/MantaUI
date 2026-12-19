// Test support: jsdom has no <dialog>.showModal() / close(). This does what the browser does (the `open` attribute, a `close` event), so a component's own wiring is under test.

export function installDialogShim(): void {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
}
