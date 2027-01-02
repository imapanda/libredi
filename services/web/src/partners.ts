import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useSession } from "./session.tsx";

/**
 * The partners of an environment, and the name of one by its id, as the messages refer to it
 * (#592): the id itself while the names load, or when they cannot. Looked up, not searched: a list
 * may show thousands of messages of hundreds of partners.
 */
export function usePartners(environment: string) {
  const { api } = useSession();
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const names = useMemo(
    () => new Map(partners.data?.items.map(({ id, name }) => [id, name])),
    [partners.data],
  );
  return { partners, nameOf: (id: string) => names.get(id) ?? id };
}
