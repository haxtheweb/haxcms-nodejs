const { HAXCMS } = require("../../../lib/HAXCMS.js");
const { listSiteRecords } = require("../../../lib/siteRecords.js");
/**
 * @OA\Get(
 *    path="/listSites",
 *    tags={"cms"},
 *    @OA\Response(
 *        response="200",
 *        description="Load a list of all sites the user has created"
 *   )
 * )
 */
async function listSites(req, res) {
  // top level fake JOS
  let returnData = {
    id: "123-123-123-123",
    title: "My sites",
    author: "me",
    description: "All of my micro sites I know and love",
    license: "by-sa",
    metadata: {
      pageCount: 0,
    },
    items: [],
  };
  // Loop through all the files in the temp directory
  returnData.items = listSiteRecords(HAXCMS);
  res.send({
    status: 200,
    data: returnData,
  });
}
module.exports = listSites;
