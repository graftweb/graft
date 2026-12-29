import { Link, useParams } from "react-router";

export function Item() {
  const { id } = useParams();
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-2xl font-semibold">Item {id}</h1>
      <p>This route is <code>/items/{id}</code>. Bound to a host path, it is a URL of the host page as well.</p>
      <Link to=".." className="underline">Back to the list</Link>
    </div>
  );
}
