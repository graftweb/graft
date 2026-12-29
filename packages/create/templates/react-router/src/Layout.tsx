import { NavLink, Outlet } from "react-router";
import { useGraftMethod } from "@graftweb/react/app";

const link = ({ isActive }: { isActive: boolean }) =>
  "rounded px-3 py-1 " + (isActive ? "bg-neutral-900 text-white dark:bg-white dark:text-neutral-900" : "hover:bg-neutral-200 dark:hover:bg-neutral-800");

export function Layout() {
  // A method the host may call. Other apps may not, unless you add allow: "*" or a list.
  useGraftMethod("app.ping", () => "pong");

  return (
    <div className="min-h-screen bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100">
      <nav className="flex gap-2 border-b border-neutral-200 p-3 dark:border-neutral-800">
        <NavLink to="/" end className={link}>Home</NavLink>
        <NavLink to="/items/1" className={link}>Item 1</NavLink>
        <NavLink to="/items/2" className={link}>Item 2</NavLink>
      </nav>
      <main className="p-6">
        <Outlet />
      </main>
    </div>
  );
}
