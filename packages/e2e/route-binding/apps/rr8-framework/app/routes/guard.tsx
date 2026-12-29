import { useBlocker } from "react-router";
export default function Guard() {
  const b = useBlocker(() => !(window as { __allow?: boolean }).__allow);
  (window as { __blocker?: string }).__blocker = b.state;
  return <p id="guard">guarded: {b.state}</p>;
}
