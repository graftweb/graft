// A stand-in GraftHost for binding tests: records mounts and lets tests drive instance state.
type Listener = (...args: any[]) => void;

export class FakeBinding {
  released = false;
  constructor(
    readonly inst: FakeInstance,
    readonly opts: Record<string, unknown>,
  ) {}
  get key() {
    return this.opts.path !== undefined ? "path:" + this.opts.path : "param:" + this.opts.param;
  }
  release() {
    if (this.released) return;
    this.released = true;
    this.inst.calls.push("release:" + this.key);
    if (this.inst.binding === this) this.inst.binding = null;
  }
}

export class FakeInstance {
  state = "loading";
  binding: FakeBinding | null = null;
  route: string;
  params: Record<string, unknown>;
  container: unknown;
  calls: string[] = [];
  frameAttributes: Record<string, unknown>;
  listeners = new Map<string, Set<Listener>>();
  readyPromise: Promise<void>;
  rejectReady!: (e: unknown) => void;
  resolveReady!: () => void;
  constructor(
    readonly id: string,
    readonly appId: string,
    container: unknown,
    opts: { route?: string; params?: Record<string, unknown>; frame?: Record<string, unknown> },
  ) {
    this.container = container;
    this.frameAttributes = { ...opts.frame };
    this.route = opts.route ?? "/";
    this.params = opts.params ?? {};
    this.readyPromise = this.newReady();
  }
  newReady() {
    const p = new Promise<void>((res, rej) => {
      this.resolveReady = res;
      this.rejectReady = rej;
    });
    p.catch(() => {});
    return p;
  }
  get ready() {
    return this.readyPromise;
  }
  on(type: string, fn: Listener) {
    let s = this.listeners.get(type);
    if (!s) this.listeners.set(type, (s = new Set()));
    s.add(fn);
    return () => s.delete(fn);
  }
  fire(type: string, ...args: unknown[]) {
    for (const fn of this.listeners.get(type) ?? []) fn(...args);
  }
  setState(next: string, error?: unknown) {
    const prev = this.state;
    this.state = next;
    if (next === "ready") this.resolveReady();
    if (next === "crashed") this.rejectReady(error ?? new Error("crashed"));
    this.fire("state", next, prev);
  }
  setFrameAttributes(a: Record<string, unknown>) {
    this.calls.push("frame:" + JSON.stringify(a));
    this.frameAttributes = { ...a };
  }
  setParams(p: Record<string, unknown>) {
    this.calls.push("setParams:" + JSON.stringify(p));
    this.params = p;
  }
  async navigate(r: string) {
    this.calls.push("navigate:" + r);
    this.route = r;
  }
  async hibernate() {
    this.calls.push("hibernate");
    this.setState("hibernated");
  }
  async terminate() {
    this.calls.push("terminate");
    this.setState("terminated");
  }
  async moveTo(c: unknown) {
    this.calls.push("moveTo");
    this.container = c;
  }
  async resume(c?: unknown) {
    this.calls.push("resume");
    if (c !== undefined) this.container = c;
    this.readyPromise = this.newReady();
    this.setState("loading");
  }
}

export class FakeHost {
  instances = new Map<string, FakeInstance>();
  mounts: { appId: string; container: unknown; opts: Record<string, unknown> }[] = [];
  methods = new Map<string, Listener>();
  lifecycle = new Set<Listener>();
  #n = 0;
  mount(appId: string, container: unknown, opts: Record<string, unknown> = {}) {
    this.mounts.push({ appId, container, opts });
    const id = (opts.instanceId as string | undefined) ?? "i" + ++this.#n;
    const existing = this.instances.get(id);
    if (existing && existing.state !== "terminated") {
      void existing.resume(container);
      if (opts.bind && !existing.binding) this.attach(existing, opts.bind as Record<string, unknown>);
      return existing;
    }
    const inst = new FakeInstance(id, appId, container, opts as { route?: string; params?: Record<string, unknown>; frame?: Record<string, unknown> });
    this.instances.set(id, inst);
    if (opts.bind) this.attach(inst, opts.bind as Record<string, unknown>);
    for (const fn of this.lifecycle) fn({ instance: inst });
    return inst;
  }
  binds: { instanceId: string; opts: Record<string, unknown> }[] = [];
  attach(inst: FakeInstance, opts: Record<string, unknown>) {
    inst.binding?.release();
    this.binds.push({ instanceId: inst.id, opts });
    inst.binding = new FakeBinding(inst, opts);
    return inst.binding;
  }
  /** As host.bindings: bind resolves once the binding code has loaded. */
  bindings = {
    bind: async (inst: FakeInstance, opts: Record<string, unknown>) => {
      await null;
      return this.attach(inst, opts);
    },
  };
  onLifecycle(_t: string, fn: Listener) {
    this.lifecycle.add(fn);
    return () => this.lifecycle.delete(fn);
  }
  expose(name: string, fn: Listener) {
    this.methods.set(name, fn);
    return () => this.methods.delete(name);
  }
  on() {
    return Object.assign(() => {}, { subscribed: Promise.resolve(), onRevoked() {} });
  }
}
