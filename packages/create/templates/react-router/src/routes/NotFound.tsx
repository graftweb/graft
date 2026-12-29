import { Link, useLocation } from "react-router";

export function NotFound() {
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-2xl font-semibold">Not found</h1>
      <p>No route for <code>{useLocation().pathname}</code>.</p>
      <Link to="/" className="underline">Home</Link>
    </div>
  );
}
