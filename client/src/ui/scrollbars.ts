// The width a thin scrollbar takes from its scroller, as `--thin-scrollbar` on the root: 0 where scrollbars lie over the
// page (touch, macOS). A column that keeps the track free (scrollbar-gutter: stable) reaches that far into the gap beside
// it, so its panels are one width with and without the scrollbar and still line up with everything above them.

export function publishScrollbarWidth(): void {
  const inner = document.createElement("div");
  inner.style.height = "100%";
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:fixed;top:0;left:0;width:64px;height:64px;overflow-y:scroll;scrollbar-width:thin;visibility:hidden;pointer-events:none";
  probe.append(inner);
  document.body.append(probe);
  const publish = (): void => document.documentElement.style.setProperty("--thin-scrollbar", `${64 - inner.getBoundingClientRect().width}px`);
  publish();
  // Browser zoom changes the scrollbar's width in CSS px.
  new ResizeObserver(publish).observe(inner);
}
