import { type RouteConfig, index, route } from "@react-router/dev/routes";
export default [
  index("routes/home.tsx"),
  route("a", "routes/a.tsx"),
  route("b", "routes/b.tsx"),
  route("items/:id", "routes/item.tsx"),
  route("guard", "routes/guard.tsx"),
  route("long", "routes/long.tsx"),
] satisfies RouteConfig;
