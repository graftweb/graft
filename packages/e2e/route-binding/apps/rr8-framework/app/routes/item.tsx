import { useParams } from "react-router";
export default function Item() {
  const p = useParams();
  return <p id="item">item {p.id}</p>;
}
