-- stores attachment metadata used by uploads and previews
ALTER TABLE ATTACHMENT ADD (
  MEDIA_WIDTH NUMBER(6),
  MEDIA_HEIGHT NUMBER(6),
  DURATION_SECONDS NUMBER(8, 2)
);
