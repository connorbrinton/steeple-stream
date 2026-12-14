function photo(src: string, label: string) {
  const image = document.createElement("img");
  image.src = "data:image/jpeg;base64," + src;
  image.alt = label;
  image.width = 160;
  image.height = 90;
  image.title = label;
  return image;
}
const url = "/api/admin/camera/references";
type Snapshot = {
  message: string;
  active: boolean;
  offset: number | null;
  backup: boolean;
  history: { time: number; preset: string; status: string; correction?: number }[];
  presets: {
    name: string;
    id: string;
    approved?: string;
    candidate?: {
      token: string;
      time: number;
      automatic: boolean;
      thumbnail: string;
      focus: number;
    };
  }[];
};
export function referencePanel(
  panel: HTMLDetailsElement,
  read: () => Promise<Snapshot>,
  post: (url: string, body: object) => Promise<Snapshot>,
  signal: AbortSignal,
) {
  const select = panel.querySelector("select")!;
  const status = panel.querySelector<HTMLElement>("[role=status]")!;
  const review = panel.querySelector<HTMLElement>("[data-review]")!;
  let busy = false;
  let key = "";
  function render(data: Snapshot) {
    status.textContent = data.message;
    panel.querySelector("[data-offset]")!.textContent =
      data.offset === null
        ? "For automatic capture, confirm two agreeing shots within an hour. Keep learned tilt and zoom when composing anchors."
        : "Estimated pan correction: " + data.offset + " units";
    panel.querySelector<HTMLAnchorElement>("a[download]")!.hidden = !data.backup;
    for (const button of panel.querySelectorAll<HTMLButtonElement>("button[data-action]")) {
      const action = button.dataset.action;
      button.hidden = action === "cancel" ? !data.active : data.active;
      button.disabled = action === "sweep" && data.offset === null;
    }
    const history = panel.querySelector("[data-history]")!;
    history.replaceChildren();
    for (const entry of data.history) {
      const line = document.createElement("p");
      line.textContent = [
        new Date(entry.time).toLocaleString(),
        entry.preset,
        entry.status,
        entry.correction === undefined ? "" : "pan " + entry.correction.toFixed(1),
      ].join(" · ");
      history.append(line);
    }
    if (!data.history.length) history.textContent = "No observations yet.";
    const next = JSON.stringify([data.presets, data.active]);
    if (next === key) return;
    key = next;
    const selected = select.value;
    select.replaceChildren();
    review.replaceChildren();
    for (const preset of data.presets) {
      select.add(new Option(preset.name, preset.id, false, preset.id === selected));
      const c = preset.candidate;
      if (!c && !preset.approved) continue;
      const title = document.createElement("h3");
      title.textContent = preset.name;
      review.append(title);
      const row = document.createElement("div");
      row.className = "controls";
      review.append(row);
      if (preset.approved) row.append(photo(preset.approved, "Approved"));
      if (!c) continue;
      const link = document.createElement("a");
      link.target = "_blank";
      link.rel = "noopener";
      link.href = url + "?image=" + encodeURIComponent(c.token);
      link.append(photo(c.thumbnail, "Inspect proposed shot"));
      row.append(link);
      const description = document.createElement("p");
      description.className = "meta";
      description.textContent =
        (c.automatic ? "Automatic" : "Manual") +
        " · " +
        new Date(c.time).toLocaleString() +
        " · Focus " +
        c.focus +
        (preset.approved ? " · Current left, proposed right" : "");
      review.append(description);
      for (const action of ["approve", "reject"]) {
        const button = document.createElement("button");
        button.className = "button";
        button.disabled = data.active;
        button.textContent =
          action === "reject"
            ? "Reject"
            : preset.approved
              ? "Replace Approved Reference"
              : "Approve";
        button.addEventListener("click", () => void update({ action, token: c.token }));
        review.append(button);
      }
    }
  }
  let timer: number | undefined;
  async function update(body?: object) {
    if (busy || signal.aborted || !panel.open) return;
    busy = true;
    clearTimeout(timer);
    try {
      render(await (body ? post(url, body) : read()));
    } catch {
      status.textContent = "Could not update references. Check camera selection and connection.";
    } finally {
      busy = false;
      if (panel.open && !signal.aborted)
        timer = window.setTimeout(
          () => void update(),
          panel.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.hidden ? 30000 : 1500,
        );
    }
  }
  panel.addEventListener("toggle", () => void update(), { signal });
  panel.querySelectorAll<HTMLButtonElement>("button[data-action]").forEach((button) =>
    button.addEventListener(
      "click",
      () => {
        const action = button.dataset.action;
        if (
          action === "sweep" &&
          !confirm(
            "This will move the camera between shots and back. Confirm the chapel is empty, lit and no one is broadcasting.",
          )
        )
          return;
        void update({ action, id: select.value, empty: action === "sweep" });
      },
      { signal },
    ),
  );
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}
