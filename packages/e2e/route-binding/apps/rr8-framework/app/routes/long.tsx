import { Link } from "react-router";
export default function Long() {
  return (
    <div>
      <div className="tall" />
      <Link id="long-to-a" to="/a">a (bottom)</Link>
    </div>
  );
}
