import { describe, expect, test } from "vitest";
import { hostAllowed, isHostEntry } from "../src/hosts.js";

describe("runtime.json hosts", () => {
  test("entries", () => {
    for (const ok of ["*", "https://erp.example.com", "http://localhost:5173", "https://*.example.com", "https://*.example.com:8443", "http://[::1]:5173", "HTTPS://*.Example.COM"]) {
      expect(isHostEntry(ok), ok).toBe(true);
    }
    for (const bad of ["", "*.example.com", "https://*", "https://*.", "https://a.*.example.com", "https://*example.com", "https://**.example.com",
      "https://example.com/", "https://example.com:99999", "ftp://example.com", "https://*.[::1]", "https://a.example.com; script-src *", "https://a b.com"]) {
      expect(isHostEntry(bad), bad).toBe(false);
    }
  });

  test("exact origins and *", () => {
    expect(hostAllowed(["*"], "https://any.where")).toBe(true);
    expect(hostAllowed(["https://erp.example.com"], "https://erp.example.com")).toBe(true);
    expect(hostAllowed(["https://erp.example.com"], "https://crm.example.com")).toBe(false);
    expect(hostAllowed([], "https://erp.example.com")).toBe(false);
    expect(hostAllowed(["https://erp.example.com:443"], "https://erp.example.com")).toBe(true);
    expect(hostAllowed(["https://ERP.example.com"], "https://erp.example.com")).toBe(true);
  });

  test("https://*.example.com: every subdomain, not the domain itself; the same scheme and port", () => {
    const hosts = ["https://*.example.com"];
    expect(hostAllowed(hosts, "https://erp.example.com")).toBe(true);
    expect(hostAllowed(hosts, "https://a.b.example.com")).toBe(true);
    expect(hostAllowed(hosts, "https://example.com")).toBe(false);
    expect(hostAllowed(hosts, "https://badexample.com")).toBe(false);
    expect(hostAllowed(hosts, "https://example.com.evil.net")).toBe(false);
    expect(hostAllowed(hosts, "http://erp.example.com")).toBe(false);
    expect(hostAllowed(hosts, "https://erp.example.com:8443")).toBe(false);
    expect(hostAllowed(["https://*.example.com:8443"], "https://erp.example.com:8443")).toBe(true);
    expect(hostAllowed(["https://*.example.com:443"], "https://erp.example.com")).toBe(true);
    expect(hostAllowed(["http://*.localhost:5173"], "http://erp.localhost:5173")).toBe(true);
  });

  test("an origin is not a pattern, and other entries are ignored", () => {
    expect(hostAllowed(["https://*.example.com"], "https://*.example.com")).toBe(false);
    expect(hostAllowed(["https://*.example.com"], "null")).toBe(false);
    expect(hostAllowed([42, null, "https://*", "https://erp.example.com"], "https://erp.example.com")).toBe(true);
  });
});
