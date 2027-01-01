import { useQuery } from "@tanstack/react-query";
import { useSession } from "./session.tsx";

/**
 * The partners of an environment, and the name of one by its id, as the messages, the endpoints and
 * the flows refer to it (#592): the id itself while the names load, or when they cannot.
 */
export function usePartners(environment: string) {
  const { api } = useSession();
  const partners = useQuery({
    queryKey: ["partners", environment],
    queryFn: () => api.listPartners({ params: { environment } }),
  });
  const nameOf = (id: string) => partners.data?.items.find((item) => item.id === id)?.name ?? id;
  return { partners, nameOf };
}
