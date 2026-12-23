import { expect, test } from "vitest";
import type { AppEndpoint } from "../../app/src/deps.js";
import type { Endpoint } from "../../app/src/rpc/index.js";
import type { Router as FacadeRouter } from "../src/deps.js";
import type { Router } from "../src/rpc/index.js";

// The rpc implementations fit the interfaces the SDK facade programs against.
test("rpc implementations satisfy the facade's interfaces", () => {
  const endpoint = (e: Endpoint): AppEndpoint => e;
  const router = (r: Router): FacadeRouter => r;
  expect(typeof endpoint).toBe("function");
  expect(typeof router).toBe("function");
});
