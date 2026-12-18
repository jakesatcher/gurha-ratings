// Open appeals and rating requests carry over from season to season: when their season is archived
// or its roster is brought into a new season, they move to that season so they can still be decided
// there (a new rating is assigned in the season the player is playing now). The season they were
// made in is kept as original_season_id.
async function carryOpenReviews(client, fromSeasonId, toSeasonId) {
  if (!fromSeasonId || !toSeasonId || fromSeasonId === toSeasonId) return { appeals: 0, requests: 0 };
  const move = (table) =>
    client.query(
      `UPDATE ${table} SET original_season_id = coalesce(original_season_id, season_id), season_id = $2
        WHERE status = 'open' AND season_id = $1`,
      [fromSeasonId, toSeasonId]
    );
  const [a, r] = [await move('rating_contests'), await move('rating_requests')];
  return { appeals: a.rowCount, requests: r.rowCount };
}

module.exports = { carryOpenReviews };
