/** Multimodal preview registry: CSP-sandboxed html, image, markdown, plus third-party extension/MIME renderers. */
export interface PreviewRequest {
  path: string; filename: string; extension: string; ext: string; mime: string; content?: string;
}
export interface PreviewDescriptor {
  kind: string; renderer: string; path: string; filename: string; extension: string; ext: string; mime: string;
  component: string; mode?: string; sandboxed?: boolean; sandbox?: string; csp?: string;
  iframe?: { src: string; sandbox: string; csp: string; referrerPolicy: string };
  src?: string; content?: string; html?: string; text?: string; message?: string; fallback?: boolean;
  [key: string]: unknown;
}
export type PreviewRenderResult = Partial<PreviewDescriptor> | string;
export interface PreviewRenderer {
  id?: string; name?: string; kind?: string; component?: string;
  extensions?: string[]; mimes?: string[]; exts?: string[]; mimeTypes?: string[];
  render: (request: PreviewRequest) => PreviewRenderResult; [key: string]: unknown;
}

const MIME: Record<string, string> = {
  html: "text/html", htm: "text/html", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", md: "text/markdown",
  markdown: "text/markdown", txt: "text/plain",
};
const SANDBOX = "allow-scripts";
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; media-src data: blob: https:; font-src data:; connect-src 'none';";
const normExt = (value: string): string => value.trim().toLowerCase().replace(/^.*[./]/, "").replace(/[^a-z0-9]+/g, "");
const normMime = (value: string): string => value.split(";")[0].trim().toLowerCase();
const listExts = (values?: string[]): string[] => (values ?? []).map(normExt).filter(Boolean);
const listMimes = (values?: string[]): string[] => (values ?? []).map(normMime).filter(Boolean);

function splitPath(filePath: string): { filename: string; ext: string } {
  const clean = filePath.split(/[?#]/)[0].replace(/\\/g, "/");
  const filename = clean.split("/").pop() || clean;
  const dot = filename.lastIndexOf(".");
  return { filename, ext: dot >= 0 ? normExt(filename.slice(dot + 1)) : "" };
}
function request(filePath: string, mime?: string): PreviewRequest {
  const { filename, ext } = splitPath(filePath);
  return {
    path: filePath, filename, extension: ext ? `.${ext}` : "", ext,
    mime: normMime(mime ?? "") || MIME[ext] || "application/octet-stream",
  };
}

const builtIns: PreviewRenderer[] = [
  {
    id: "html", kind: "html", component: "iframe", extensions: ["html", "htm"],
    mimes: ["text/html", "application/xhtml+xml"],
    render: (req) => ({
      kind: "html", component: "iframe", sandboxed: true, sandbox: SANDBOX, csp: CSP,
      iframe: { src: req.path, sandbox: SANDBOX, csp: CSP, referrerPolicy: "no-referrer" },
      html: `<iframe src="${req.path.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" sandbox="${SANDBOX}" referrerpolicy="no-referrer"></iframe>`,
    }),
  },
  {
    id: "image", kind: "image", component: "img", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"],
    mimes: ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"],
    render: (req) => ({ kind: "image", component: "img", src: req.path, alt: req.filename, sandboxed: req.mime === "image/svg+xml" }),
  },
  {
    id: "markdown", kind: "markdown", component: "markdown", extensions: ["md", "markdown"],
    mimes: ["text/markdown", "text/x-markdown"],
    render: (req) => ({ kind: "markdown", component: "markdown", content: req.content ?? "", text: req.content ?? "", source: req.path }),
  },
];

export class PreviewRegistry {
  private items: PreviewRenderer[] = [];
  constructor(seed: PreviewRenderer[] = builtIns) { for (const renderer of seed) this.register(renderer); }

  register(renderer: PreviewRenderer): this {
    if (!renderer || typeof renderer.render !== "function") throw new TypeError("PreviewRenderer.render must be a function");
    const id = renderer.id || renderer.name || renderer.kind || `renderer-${this.items.length + 1}`;
    const entry = { ...renderer, id };
    const index = this.items.findIndex((item) => item.id === id);
    if (index >= 0) this.items[index] = entry;
    else this.items.push(entry);
    return this;
  }
  unregister(id: string): this { this.items = this.items.filter((item) => item.id !== id); return this; }
  get renderers(): PreviewRenderer[] { return [...this.items]; }
  list(): PreviewRenderer[] { return this.renderers; }
  has(filePath: string, mime?: string): boolean { return this.match(filePath, mime) !== undefined; }

  resolve(filePath: string, mime?: string): PreviewDescriptor {
    const req = request(filePath, mime);
    const renderer = this.match(filePath, mime);
    if (!renderer) return { ...req, kind: "unsupported", renderer: "unsupported", component: "custom", fallback: true, message: `No preview renderer registered for ${req.path}.` };
    const rendered = renderer.render(req);
    const raw: Record<string, unknown> = typeof rendered === "string" ? { content: rendered } : { ...(rendered as Record<string, unknown>) };
    const id = String(renderer.id || renderer.name || renderer.kind || "custom");
    const component = String(raw.component || renderer.component || "custom");
    return { ...req, ...raw, kind: String(raw.kind || renderer.kind || id), renderer: String(raw.renderer || id), path: req.path, filename: req.filename, extension: req.extension, ext: req.ext, mime: String(raw.mime || req.mime), component, mode: String(raw.mode || component) } as PreviewDescriptor;
  }
  render(filePath: string, mime?: string): PreviewDescriptor { return this.resolve(filePath, mime); }

  private match(filePath: string, mime?: string): PreviewRenderer | undefined {
    const { ext } = splitPath(filePath);
    const wantedMime = normMime(mime ?? "");
    if (wantedMime) {
      const byMime = this.items.find((item) => [...listMimes(item.mimes), ...listMimes(item.mimeTypes)].includes(wantedMime));
      if (byMime) return byMime;
    }
    const byExt = this.items.find((item) => [...listExts(item.extensions), ...listExts(item.exts)].includes(ext));
    if (byExt) return byExt;
    const inferred = MIME[ext];
    if (!inferred) return undefined;
    return this.items.find((item) => [...listMimes(item.mimes), ...listMimes(item.mimeTypes)].includes(inferred));
  }
}

export const createPreviewRegistry = (seed?: PreviewRenderer[]): PreviewRegistry => new PreviewRegistry(seed);
export const previewRegistry = createPreviewRegistry();
