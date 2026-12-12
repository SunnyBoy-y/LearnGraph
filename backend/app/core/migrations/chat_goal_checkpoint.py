from sqlalchemy import inspect
from sqlalchemy.engine import Connection
from sqlalchemy.schema import CreateColumn


def apply_chat_goal_checkpoint(connection: Connection) -> None:
    from app.domain.models import ChatGoalRun

    table = ChatGoalRun.__table__
    if not inspect(connection).has_table(table.name):
        table.create(connection, checkfirst=True)
    elif "checkpoint" not in {item["name"] for item in inspect(connection).get_columns(table.name)}:
        ddl = str(CreateColumn(table.c.checkpoint).compile(dialect=connection.dialect))
        connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')
