"""Task request/response schemas."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Literal

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    field_serializer,
    model_validator,
)

from app.core.time import ensure_utc
from app.models.task import Priority, Status
from app.schemas.common import reject_null_for_non_nullable_fields


class Task(BaseModel):
    """The public representation of a task."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    description: str | None = None
    status: Status
    priority: Priority | None = None
    assignee_id: str | None = Field(default=None, serialization_alias="assigneeId")
    due_date: datetime | None = Field(default=None, serialization_alias="dueDate")
    created_at: datetime = Field(serialization_alias="createdAt")
    updated_at: datetime = Field(serialization_alias="updatedAt")
    created_by: str | None = Field(serialization_alias="createdBy")
    updated_by: str | None = Field(serialization_alias="updatedBy")

    @field_serializer("created_at", "updated_at", "due_date")
    def _serialize_datetimes(self, value: datetime | None) -> datetime | None:
        # SQLite reads DateTime back naive; normalize so every endpoint emits UTC.
        return ensure_utc(value) if value is not None else None


class TaskCreateRequest(BaseModel):
    """Body of POST /tasks."""

    title: str = Field(min_length=1, max_length=255)
    description: str | None = None
    status: Status = Status.TODO
    priority: Priority | None = None
    assignee_id: str | None = Field(default=None, validation_alias="assigneeId")
    due_date: AwareDatetime | None = Field(default=None, validation_alias="dueDate")


class TaskUpdateRequest(BaseModel):
    """Body of PATCH /tasks/{id}; omitted fields are unchanged, explicit null clears."""

    title: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = None
    status: Status | None = None
    priority: Priority | None = None
    assignee_id: str | None = Field(default=None, validation_alias="assigneeId")
    due_date: AwareDatetime | None = Field(default=None, validation_alias="dueDate")

    @model_validator(mode="after")
    def _reject_null_for_non_nullable_fields(self) -> TaskUpdateRequest:
        """``title`` and ``status`` are not nullable per the contract, unlike the
        clearable fields (description, priority, assigneeId, dueDate)."""
        reject_null_for_non_nullable_fields(self, "title", "status")
        return self


class BulkFailure(BaseModel):
    """A single id that was not updated, and the reason."""

    id: str
    reason: str


class TaskBulkUpdateRequest(BaseModel):
    """Body of PATCH /tasks/bulk; requires one of status, priority, assigneeId, or dueDate."""

    ids: list[str] = Field(min_length=1)
    status: Status | None = None
    priority: Priority | None = None
    assignee_id: str | None = Field(default=None, validation_alias="assigneeId")
    due_date: AwareDatetime | None = Field(default=None, validation_alias="dueDate")

    @model_validator(mode="after")
    def _reject_null_status(self) -> TaskBulkUpdateRequest:
        if "status" in self.model_fields_set and self.status is None:
            raise ValueError("status cannot be null")
        return self

    @model_validator(mode="after")
    def _require_update_field(self) -> TaskBulkUpdateRequest:
        if not self.model_fields_set.intersection(
            {"status", "priority", "assignee_id", "due_date"}
        ):
            raise ValueError(
                "At least one of status, priority, assigneeId, or dueDate is required."
            )
        return self


class TaskBulkUpdateResponse(BaseModel):
    """Result of a bulk update: how many tasks updated, plus per-id failures."""

    updated: int
    failed: list[BulkFailure]


class ImportReason(StrEnum):
    """The stable reason vocabulary for an invalid or failed import row (spec #45)."""

    DUPLICATE_ID = "duplicate_id"
    NOT_FOUND = "not_found"
    INVALID_TITLE = "invalid_title"
    INVALID_STATUS = "invalid_status"
    INVALID_PRIORITY = "invalid_priority"
    UNKNOWN_ASSIGNEE = "unknown_assignee"
    INVALID_DUE_DATE = "invalid_due_date"


class TaskImportRow(BaseModel):
    """One parsed CSV row; only the columns present in the header are set."""

    line: int = Field(ge=1)
    id: str | None = None
    title: str | None = None
    description: str | None = None
    status: str | None = None
    priority: str | None = None
    assignee: str | None = None
    due_date: str | None = Field(default=None, validation_alias="dueDate")


class TaskImportRequest(BaseModel):
    """Body of POST /tasks/import: the parsed rows plus whether to apply them."""

    dry_run: bool = Field(validation_alias="dryRun")
    rows: list[TaskImportRow] = Field(max_length=5000)


class TaskImportPlanEntry(BaseModel):
    """A dry-run classification for one row."""

    line: int
    action: Literal["create", "update", "invalid"]
    id: str | None = None
    reason: ImportReason | None = None


class TaskImportPreviewSummary(BaseModel):
    """How many rows a dry run would create, update, or reject."""

    create: int
    update: int
    invalid: int


class TaskImportPreviewResponse(BaseModel):
    """Result of a dry-run import: the per-row plan and its counts."""

    plan: list[TaskImportPlanEntry]
    summary: TaskImportPreviewSummary


class TaskImportResultEntry(BaseModel):
    """The outcome of applying one row."""

    line: int
    status: Literal["created", "updated", "failed"]
    id: str | None = None
    reason: ImportReason | None = None


class TaskImportApplySummary(BaseModel):
    """How many rows an apply created, updated, or failed."""

    created: int
    updated: int
    failed: int


class TaskImportApplyResponse(BaseModel):
    """Result of an applied import: per-row results and their counts."""

    results: list[TaskImportResultEntry]
    summary: TaskImportApplySummary
