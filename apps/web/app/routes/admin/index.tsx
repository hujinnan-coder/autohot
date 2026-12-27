import { redirect } from "react-router";

export function loader() {
  throw redirect("/admin/runs");
}

export default function AdminIndex() {
  return null;
}
