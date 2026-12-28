-- Migration: merge OWNER into ADMIN, add ADMIN_TITLE, role permission flags, and CHAT_MEMBER_ROLE junction table
-- Idempotent Oracle PL/SQL migration. Run manually against the target schema.

-- 1. Normalize existing OWNER rows to ADMIN
UPDATE CHAT_MEMBER
SET ROLE = 'ADMIN'
WHERE ROLE = 'OWNER';

-- 2. Replace old CHECK constraint on CHAT_MEMBER.ROLE with named CK_CM_ROLE
DECLARE
    v_has_ck_cm_role NUMBER := 0;
    v_cond           VARCHAR2(4000);
BEGIN
    FOR rec IN (
        SELECT uc.CONSTRAINT_NAME, uc.SEARCH_CONDITION
        FROM USER_CONSTRAINTS uc
        JOIN USER_CONS_COLUMNS ucc
          ON ucc.CONSTRAINT_NAME = uc.CONSTRAINT_NAME
         AND ucc.TABLE_NAME = uc.TABLE_NAME
        WHERE uc.TABLE_NAME = 'CHAT_MEMBER'
          AND uc.CONSTRAINT_TYPE = 'C'
          AND ucc.COLUMN_NAME = 'ROLE'
          AND uc.CONSTRAINT_NAME <> 'CK_CM_ROLE'
    ) LOOP
        v_cond := UPPER(TRIM(rec.SEARCH_CONDITION));
        IF v_cond LIKE '%OWNER%' OR (v_cond LIKE '%IN%' AND v_cond LIKE '%ROLE%') THEN
            EXECUTE IMMEDIATE 'ALTER TABLE CHAT_MEMBER DROP CONSTRAINT "' || rec.CONSTRAINT_NAME || '"';
        END IF;
    END LOOP;

    SELECT COUNT(*)
    INTO v_has_ck_cm_role
    FROM USER_CONSTRAINTS
    WHERE TABLE_NAME = 'CHAT_MEMBER'
      AND CONSTRAINT_NAME = 'CK_CM_ROLE';

    IF v_has_ck_cm_role = 0 THEN
        EXECUTE IMMEDIATE 'ALTER TABLE CHAT_MEMBER ADD CONSTRAINT CK_CM_ROLE CHECK (ROLE IN (''ADMIN'', ''MEMBER''))';
    END IF;
END;
/

-- 3. Add visual-only ADMIN_TITLE column to CHAT_MEMBER (authorization always checks ROLE = 'ADMIN')
DECLARE
    v_col_exists NUMBER := 0;
BEGIN
    SELECT COUNT(*)
    INTO v_col_exists
    FROM USER_TAB_COLUMNS
    WHERE TABLE_NAME = 'CHAT_MEMBER'
      AND COLUMN_NAME = 'ADMIN_TITLE';

    IF v_col_exists = 0 THEN
        EXECUTE IMMEDIATE 'ALTER TABLE CHAT_MEMBER ADD (ADMIN_TITLE VARCHAR2(40 CHAR))';
    END IF;
END;
/

-- 4. Add 5 explicit permission flags to GROUP_ROLE with named CK_GR_* constraints
DECLARE
    PROCEDURE add_role_flag(
        p_column     IN VARCHAR2,
        p_default    IN VARCHAR2,
        p_constraint IN VARCHAR2
    ) IS
        v_col_exists NUMBER := 0;
        v_ck_exists  NUMBER := 0;
    BEGIN
        SELECT COUNT(*)
        INTO v_col_exists
        FROM USER_TAB_COLUMNS
        WHERE TABLE_NAME = 'GROUP_ROLE'
          AND COLUMN_NAME = p_column;

        IF v_col_exists = 0 THEN
            EXECUTE IMMEDIATE
                'ALTER TABLE GROUP_ROLE ADD (' || p_column || ' CHAR(1) DEFAULT ''' || p_default || ''' NOT NULL)';
        END IF;

        SELECT COUNT(*)
        INTO v_ck_exists
        FROM USER_CONSTRAINTS
        WHERE TABLE_NAME = 'GROUP_ROLE'
          AND CONSTRAINT_NAME = p_constraint;

        IF v_ck_exists = 0 THEN
            EXECUTE IMMEDIATE
                'ALTER TABLE GROUP_ROLE ADD CONSTRAINT ' || p_constraint ||
                ' CHECK (' || p_column || ' IN (''Y'', ''N''))';
        END IF;
    END;
BEGIN
    add_role_flag('CAN_VIEW_SUBMISSIONS', 'N', 'CK_GR_VIEW_SUBMISSIONS');
    add_role_flag('CAN_SEND_MESSAGES',    'Y', 'CK_GR_SEND_MESSAGES');
    add_role_flag('CAN_MANAGE_TASKS',     'N', 'CK_GR_MANAGE_TASKS');
    add_role_flag('CAN_MANAGE_ROLES',     'N', 'CK_GR_MANAGE_ROLES');
    add_role_flag('CAN_MANAGE_MEMBERS',   'N', 'CK_GR_MANAGE_MEMBERS');
END;
/

-- 5. Create CHAT_MEMBER_ROLE junction table and IDX_CMR_ROLE index
DECLARE
    v_table_exists NUMBER := 0;
    v_index_exists NUMBER := 0;
BEGIN
    SELECT COUNT(*)
    INTO v_table_exists
    FROM USER_TABLES
    WHERE TABLE_NAME = 'CHAT_MEMBER_ROLE';

    IF v_table_exists = 0 THEN
        EXECUTE IMMEDIATE '
            CREATE TABLE CHAT_MEMBER_ROLE (
                CHAT_ID     NUMBER NOT NULL,
                USER_ID     NUMBER NOT NULL,
                ROLE_ID     NUMBER NOT NULL,
                ASSIGNED_AT TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT PK_CHAT_MEMBER_ROLE PRIMARY KEY (CHAT_ID, USER_ID, ROLE_ID),
                CONSTRAINT FK_CMR_MEMBER FOREIGN KEY (CHAT_ID, USER_ID)
                    REFERENCES CHAT_MEMBER (CHAT_ID, USER_ID) ON DELETE CASCADE,
                CONSTRAINT FK_CMR_ROLE FOREIGN KEY (CHAT_ID, ROLE_ID)
                    REFERENCES GROUP_ROLE (CHAT_ID, ROLE_ID) ON DELETE CASCADE
            )
        ';
    END IF;

    SELECT COUNT(*)
    INTO v_index_exists
    FROM USER_INDEXES
    WHERE INDEX_NAME = 'IDX_CMR_ROLE';

    IF v_index_exists = 0 THEN
        EXECUTE IMMEDIATE 'CREATE INDEX IDX_CMR_ROLE ON CHAT_MEMBER_ROLE (CHAT_ID, ROLE_ID)';
    END IF;
END;
/

-- 6. Backfill CHAT_MEMBER_ROLE from legacy CHAT_MEMBER.CUSTOM_ROLE_ID, then drop FK and column
DECLARE
    v_col_exists NUMBER := 0;
    v_fk_exists  NUMBER := 0;
BEGIN
    SELECT COUNT(*)
    INTO v_col_exists
    FROM USER_TAB_COLUMNS
    WHERE TABLE_NAME = 'CHAT_MEMBER'
      AND COLUMN_NAME = 'CUSTOM_ROLE_ID';

    IF v_col_exists > 0 THEN
        EXECUTE IMMEDIATE '
            INSERT INTO CHAT_MEMBER_ROLE (CHAT_ID, USER_ID, ROLE_ID)
            SELECT cm.CHAT_ID, cm.USER_ID, cm.CUSTOM_ROLE_ID
            FROM CHAT_MEMBER cm
            JOIN GROUP_ROLE gr
              ON gr.CHAT_ID = cm.CHAT_ID
             AND gr.ROLE_ID = cm.CUSTOM_ROLE_ID
            WHERE cm.CUSTOM_ROLE_ID IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM CHAT_MEMBER_ROLE cmr
                  WHERE cmr.CHAT_ID = cm.CHAT_ID
                    AND cmr.USER_ID = cm.USER_ID
                    AND cmr.ROLE_ID = cm.CUSTOM_ROLE_ID
              )
        ';
    END IF;

    SELECT COUNT(*)
    INTO v_fk_exists
    FROM USER_CONSTRAINTS
    WHERE TABLE_NAME = 'CHAT_MEMBER'
      AND CONSTRAINT_NAME = 'FK_CM_CUSTOM_ROLE';

    IF v_fk_exists > 0 THEN
        EXECUTE IMMEDIATE 'ALTER TABLE CHAT_MEMBER DROP CONSTRAINT FK_CM_CUSTOM_ROLE';
    END IF;

    IF v_col_exists > 0 THEN
        EXECUTE IMMEDIATE 'ALTER TABLE CHAT_MEMBER DROP COLUMN CUSTOM_ROLE_ID';
    END IF;
END;
/

COMMIT;

/*
-- ROLLBACK (run manually only if reverting this migration):
--
-- ALTER TABLE CHAT_MEMBER ADD (CUSTOM_ROLE_ID NUMBER);
-- ALTER TABLE CHAT_MEMBER ADD CONSTRAINT FK_CM_CUSTOM_ROLE
--     FOREIGN KEY (CHAT_ID, CUSTOM_ROLE_ID) REFERENCES GROUP_ROLE (CHAT_ID, ROLE_ID);
--
-- UPDATE CHAT_MEMBER cm
-- SET CUSTOM_ROLE_ID = (
--     SELECT MIN(cmr.ROLE_ID)
--     FROM CHAT_MEMBER_ROLE cmr
--     WHERE cmr.CHAT_ID = cm.CHAT_ID AND cmr.USER_ID = cm.USER_ID
-- )
-- WHERE EXISTS (
--     SELECT 1 FROM CHAT_MEMBER_ROLE cmr
--     WHERE cmr.CHAT_ID = cm.CHAT_ID AND cmr.USER_ID = cm.USER_ID
-- );
--
-- DROP INDEX IDX_CMR_ROLE;
-- DROP TABLE CHAT_MEMBER_ROLE;
--
-- ALTER TABLE GROUP_ROLE DROP CONSTRAINT CK_GR_VIEW_SUBMISSIONS;
-- ALTER TABLE GROUP_ROLE DROP CONSTRAINT CK_GR_SEND_MESSAGES;
-- ALTER TABLE GROUP_ROLE DROP CONSTRAINT CK_GR_MANAGE_TASKS;
-- ALTER TABLE GROUP_ROLE DROP CONSTRAINT CK_GR_MANAGE_ROLES;
-- ALTER TABLE GROUP_ROLE DROP CONSTRAINT CK_GR_MANAGE_MEMBERS;
-- ALTER TABLE GROUP_ROLE DROP (
--     CAN_VIEW_SUBMISSIONS,
--     CAN_SEND_MESSAGES,
--     CAN_MANAGE_TASKS,
--     CAN_MANAGE_ROLES,
--     CAN_MANAGE_MEMBERS
-- );
--
-- ALTER TABLE CHAT_MEMBER DROP COLUMN ADMIN_TITLE;
-- ALTER TABLE CHAT_MEMBER DROP CONSTRAINT CK_CM_ROLE;
-- ALTER TABLE CHAT_MEMBER ADD CONSTRAINT CK_CM_ROLE CHECK (ROLE IN ('OWNER', 'ADMIN', 'MEMBER'));
-- COMMIT;
*/
