// The run's settings from the environment, shared by apps.spec.ts and setup.ts.
export const kind = process.env.RB_HARNESS === "graft" ? "graft" : "lab";
export const nonav = !!process.env.NONAV;
export const ablate = process.env.ABLATE ?? "";
export const options = process.env.RB_OPTIONS ?? "";
/** The results' label: results/<label>-<browser>.jsonl. */
export const label = process.env.RB_LABEL ?? kind + (nonav ? "-nonav" : "") + (ablate ? "-ab-" + ablate.replace(/,/g, "+") : "") + (options ? "-opt" : "") + (process.env.RB_LITE ? "-lite" : "");
