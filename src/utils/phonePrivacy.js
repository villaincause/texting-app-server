// a saved user id alone does not grant access after their number changes
export function visiblePhoneSql(userAlias, viewerBind) {
  return `CASE
    WHEN ${userAlias}.USER_ID = :${viewerBind}
      OR ${userAlias}.PHONE_VISIBILITY = 'EVERYONE'
      OR EXISTS (
        SELECT 1 FROM CONTACTS known
        WHERE known.USER_ID = :${viewerBind}
          AND known.CONTACT_USER_ID = ${userAlias}.USER_ID
          AND known.MATCHED_PHONE_NUMBER = ${userAlias}.PHONE_NUMBER
      )
    THEN ${userAlias}.PHONE_NUMBER
  END`;
}
