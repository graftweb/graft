export function lab(): any {
  const w = window as any;
  return (w.__lab ??= { adapter: null, events: [], mounts: 0, frames: [], block: false });
}
