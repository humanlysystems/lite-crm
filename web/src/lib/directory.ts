import { useEffect, useState } from "react";
import { api } from "./api";
import type { Owner } from "./crm";

// The people list changes rarely; one fetch per page load is enough for owner pickers.
let cached: Promise<Owner[]> | null = null;

export function usePeople(): Owner[] {
  const [people, setPeople] = useState<Owner[]>([]);
  useEffect(() => {
    cached ??= api<{ users: Owner[] }>("GET", "/api/directory/users")
      .then((r) => r.users)
      .catch(() => {
        cached = null; // try again next time a picker mounts
        return [];
      });
    let live = true;
    void cached.then((list) => live && setPeople(list));
    return () => {
      live = false;
    };
  }, []);
  return people;
}

export const personLabel = (p: { name: string; email: string }) => p.name || p.email;
