-- adds client message ids for matching sends and retries
ALTER TABLE MESSAGE ADD CLIENT_MESSAGE_ID VARCHAR2(64);

-- legacy rows are omitted from the index because all three expressions are null
CREATE UNIQUE INDEX UK_MESSAGE_CLIENT_ID ON MESSAGE (
  CLIENT_MESSAGE_ID,
  CASE WHEN CLIENT_MESSAGE_ID IS NOT NULL THEN CHAT_ID END,
  CASE WHEN CLIENT_MESSAGE_ID IS NOT NULL THEN SENDER_ID END
);
