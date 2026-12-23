import { expect, test } from "vitest";
import type { Router } from "../src/rpc/router.js";
import type { StorageRouter } from "../src/storage/service.js";
import type { StorageEndpoint } from "@graftweb/app/storage";
import type { Endpoint } from "../../app/src/rpc/endpoint.js";

// The storage service and the app storage are written against small interfaces; the real
// router and endpoint must satisfy them.
const routerFits = (r: Router): StorageRouter => r;
const endpointFits = (e: Endpoint): StorageEndpoint => e;

test("the router and the endpoint fit the storage interfaces", () => {
  expect(typeof routerFits).toBe("function");
  expect(typeof endpointFits).toBe("function");
});
