import {
  redirectRetiredRoute,
  type RetiredRouteSearchParams,
} from '../../retired-route';

/** Job credentials moved under Work › Jobs; `/jobs/credentials` is retired. */
export default function RetiredJobCredentialsPage({
  searchParams,
}: {
  searchParams: Promise<RetiredRouteSearchParams>;
}) {
  return redirectRetiredRoute('/work/jobs/credentials', searchParams);
}
