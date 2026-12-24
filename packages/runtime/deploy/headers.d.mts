// Types of headers.mjs, for the TypeScript of this package (src/node.ts) and its users.
export declare const LOADER: string;
export declare const COMMON: Record<string, string>;
export declare function loaderHeaders(frameAncestors?: string): Record<string, string>;
export declare const RULES: [string, Record<string, string>][];
export declare function headersFor(path: string, opts?: { loader?: boolean; frameAncestors?: string }): Record<string, string>;
