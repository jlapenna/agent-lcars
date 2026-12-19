import {
  redirectRetiredRoute,
  type RetiredRouteSearchParams,
} from '../retired-route';

/** Jobs moved under Work; `/jobs` is retired. */
export default function RetiredJobsPage({
  searchParams,
}: {
  searchParams: Promise<RetiredRouteSearchParams>;
}) {
  return redirectRetiredRoute('/work/jobs', searchParams);
}
