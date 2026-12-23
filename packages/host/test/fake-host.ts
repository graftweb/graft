// A stand-in GraftHost for binding tests: records mounts and lets tests drive instance state.
type Listener = (...args: any[]) => void;

export class FakeInstance {
  state = "loading";
  route: string;
  params: Record<string, unknown>;
  container: unknown;
  calls: string[] = [];
  listeners = new Map<string, Set<Listener>>();
  readyPromise: Promise<void>;
  rejectReady!: (e: unknown) => void;
  resolveReady!: () => void;
  constructor(
    readonly id: string,
    readonly appId: string,
    container: unknown,
    opts: { route?: string; params?: Record<string, unknown> },
  ) {
    this.container = container;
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
      return existing;
    }
    const inst = new FakeInstance(id, appId, container, opts as { route?: string; params?: Record<string, unknown> });
    this.instances.set(id, inst);
    for (const fn of this.lifecycle) fn({ instance: inst });
    return inst;
  }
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
