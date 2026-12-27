// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";

const install = vi.fn();
vi.mock("@graftweb/protocol/history-shim", () => ({ installHistoryShim: install }));

test("importing @graftweb/app/history installs the shim in this window, once", async () => {
  await import("@graftweb/app/history");
  await import("@graftweb/app/history");
  expect(install).toHaveBeenCalledTimes(1);
  expect(install).toHaveBeenCalledWith(window);
});
