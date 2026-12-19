import {
  redirectRetiredRoute,
  type RetiredRouteSearchParams,
} from '../retired-route';

/** Agents folded into Bridge; `/agents` is retired. */
export default function RetiredAgentsPage({
  searchParams,
}: {
  searchParams: Promise<RetiredRouteSearchParams>;
}) {
  return redirectRetiredRoute('/', searchParams);
}
