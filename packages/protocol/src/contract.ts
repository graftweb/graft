/**
 * Typed contracts: one definition of methods and events, used by the side that
 * implements them and the side that calls them (docs/design/04 §SDK.5).
 * At run time a contract carries only names and flags (and optional schemas).
 */
import type { CallContext, CallOptions } from "./api.js";
import { assertName, isReservedName } from "./names.js";
import { GraftError } from "./errors.js";
import type { Untransfer } from "./transfer.js";
import type { EventSchema, MethodSchema } from "./wire.js";

/** The Standard Schema interface (standardschema.dev), declared here to avoid a dependency. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}
export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: ReadonlyArray<unknown> }> };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyFn = (...args: any[]) => any;

export interface MethodOptions {
  args?: readonly StandardSchemaV1[];
  returns?: StandardSchemaV1;
  /** For capability descriptions (graft.describe, describeForAI). */
  description?: string;
  /** JSON Schemas of the parameters and result, for capability descriptions. */
  jsonSchema?: MethodSchema;
  /** The method waits for the user: exposed, it is interactive (no call deadline; ExposeOptions.interactive of the host). */
  interactive?: boolean;
}

export interface MethodSpec<F extends AnyFn = AnyFn> {
  readonly kind: "method";
  readonly options: MethodOptions;
  /** Type only. */
  readonly __fn?: F;
}

export interface EventOptions {
  await?: boolean;
  cancelable?: boolean;
  description?: string;
  jsonSchema?: EventSchema;
}

export interface EventSpec<P = unknown, O extends EventOptions = EventOptions> {
  readonly kind: "event";
  readonly options: O;
  /** Type only. */
  readonly __payload?: P;
}

export function method<F extends AnyFn>(options: MethodOptions = {}): MethodSpec<F> {
  return { kind: "method", options };
}

export function event<P = void, O extends EventOptions = {}>(options?: O): EventSpec<P, O> {
  return { kind: "event", options: (options ?? {}) as O };
}

export interface MethodRef<F extends AnyFn = AnyFn> {
  readonly name: string;
  readonly options: MethodOptions;
  readonly __fn?: F;
}

export interface EventRef<P = unknown, O extends EventOptions = EventOptions> {
  readonly name: string;
  readonly await: boolean;
  readonly cancelable: boolean;
  readonly description?: string;
  readonly jsonSchema?: EventSchema;
  readonly __payload?: P;
  readonly __options?: O;
}

export interface ContractSpec {
  methods?: Record<string, MethodSpec>;
  events?: Record<string, EventSpec>;
}

export interface Contract<S extends ContractSpec = ContractSpec> {
  readonly namespace: string;
  readonly methods: { readonly [K in keyof S["methods"]]: S["methods"][K] extends MethodSpec<infer F> ? MethodRef<F> : never };
  readonly events: { readonly [K in keyof S["events"]]: S["events"][K] extends EventSpec<infer P, infer O> ? EventRef<P, O> : never };
}

/**
 * Define a contract. Full names are "<namespace>.<key>"; they must be valid names
 * (E_INVALID_NAME), and the graft namespace is reserved (E_RESERVED) unless
 * allowReserved is set by the host's built-in contracts.
 */
export function defineContract<const S extends ContractSpec>(namespace: string, spec: S, allowReserved = false): Contract<S> {
  assertName(namespace, "contract namespace", true);
  if (!allowReserved && isReservedName(namespace)) {
    throw new GraftError("E_RESERVED", `contract namespace '${namespace}' is reserved`);
  }
  const methods: Record<string, MethodRef> = {};
  for (const [key, m] of Object.entries(spec.methods ?? {})) {
    if (m.kind !== "method") throw new GraftError("E_INVALID_NAME", `'${key}' is not a method()`);
    const name = `${namespace}.${key}`;
    assertName(name, "method name", true);
    methods[key] = Object.freeze({ name, options: m.options });
  }
  const events: Record<string, EventRef> = {};
  for (const [key, e] of Object.entries(spec.events ?? {})) {
    if (e.kind !== "event") throw new GraftError("E_INVALID_NAME", `'${key}' is not an event()`);
    const name = `${namespace}.${key}`;
    assertName(name, "event name", true);
    const ref: { name: string; await: boolean; cancelable: boolean; description?: string; jsonSchema?: EventSchema } = { name, await: e.options.await === true, cancelable: e.options.cancelable === true };
    if (e.options.description !== undefined) ref.description = e.options.description;
    if (e.options.jsonSchema !== undefined) ref.jsonSchema = e.options.jsonSchema;
    events[key] = Object.freeze(ref);
  }
  return Object.freeze({ namespace, methods: Object.freeze(methods), events: Object.freeze(events) }) as unknown as Contract<S>;
}

export function isContract(value: unknown): value is Contract {
  const v = value as Partial<Contract> | null;
  return !!v && typeof v === "object" && typeof v.namespace === "string" && typeof v.methods === "object" && typeof v.events === "object";
}

export type UntransferAll<A extends readonly unknown[]> = { [K in keyof A]: Untransfer<A[K]> };

/** A remote method: call it with the contract's arguments; .with(opts) adds call options. */
export type RemoteMethod<F extends AnyFn> = ((...args: Parameters<F>) => Promise<Untransfer<Awaited<ReturnType<F>>>>) & {
  with(options: CallOptions): (...args: Parameters<F>) => Promise<Untransfer<Awaited<ReturnType<F>>>>;
};

export type RemoteOf<C extends Contract> = {
  readonly [K in keyof C["methods"]]: C["methods"][K] extends MethodRef<infer F> ? RemoteMethod<F> : never;
};

/**
 * What implementing a contract takes: each method gets its arguments (untransferred) and the call context, last
 * (the default) or, with the expose option context: "first", first.
 */
export type ImplOf<C extends Contract, P extends "first" | "last" = "last"> = {
  [K in keyof C["methods"]]: C["methods"][K] extends MethodRef<infer F>
    ? (...args: P extends "first" ? [CallContext, ...UntransferAll<Parameters<F>>] : [...UntransferAll<Parameters<F>>, CallContext]) => ReturnType<F> | Promise<Awaited<ReturnType<F>>>
    : never;
};

/** Where a method's implementation gets the call context: after the arguments (default), or before them. */
export type ContextPosition = "first" | "last";

/** A method called as fn(...args, ctx), for an implementation that takes the context at the given position. */
export const contextAt = <F extends (...a: any[]) => unknown>(fn: F, at?: ContextPosition): F =>
  at == "first" ? (((...a: unknown[]) => fn(a.pop(), ...a)) as F) : fn;

export type PayloadOf<E> = E extends EventRef<infer P> ? P : unknown;
