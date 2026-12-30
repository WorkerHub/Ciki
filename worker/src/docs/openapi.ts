/**
 * Ciki OpenAPI 3.1 规范生成器。
 *
 * 覆盖对外开放的全部令牌读写接口、Agent 评论端点与公开发现面。
 * 版本号与实例构建版本严格同源（info.version），包含契约版本 x-contract-version。
 */

export const CONTRACT_VERSION = "1.0.0"

export function buildOpenApiSpec(version: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Ciki API",
      version,
      description:
        "Ciki 知识库实例对外接口规范。包含只读令牌 API、读写令牌 API、Agent 评论写端点及公开发现入口。",
      "x-contract-version": CONTRACT_VERSION
    },
    servers: [
      {
        url: "/",
        description: "当前 Ciki 实例"
      }
    ],
    components: {
      securitySchemes: {
        ReadTokenAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "只读 API 令牌（Authorization: Bearer <token>）。校验链：令牌→所属账号→目标空间成员（具备任意成员角色且空间在令牌授权范围内）。"
        },
        WriteTokenAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "读写 API 令牌（Authorization: Bearer <token>）。校验链：令牌→所属账号→目标空间成员（具备 editor 及以上角色且空间在令牌授权范围内）。"
        }
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "string",
              description: "错误信息描述"
            },
            code: {
              type: "string",
              description: "业务错误代码（可选）"
            },
            limit: {
              type: "string",
              description: "命中的体积门名称（仅 PAYLOAD_TOO_LARGE 出现）"
            },
            limitBytes: {
              type: "integer",
              description: "命中的体积门上限字节数（仅 PAYLOAD_TOO_LARGE 出现）"
            },
            actualBytes: {
              type: "integer",
              description: "实际字节数（仅 PAYLOAD_TOO_LARGE 出现）"
            },
            current_version_no: {
              type: "integer",
              description: "当前页面版本号（仅 VERSION_CONFLICT 出现）"
            },
            current_updated_at: {
              type: "string",
              format: "date-time",
              description: "当前页面更新时间（仅 VERSION_CONFLICT 出现）"
            }
          }
        },
        TokenMeResponse: {
          type: "object",
          required: ["user", "token", "spaces"],
          properties: {
            user: {
              type: "object",
              required: [
                "id",
                "username",
                "kind",
                "role",
                "owner_user_id",
                "owner_username"
              ],
              properties: {
                id: { type: "integer", description: "操作身份用户 ID" },
                username: { type: "string", description: "操作身份用户名" },
                kind: {
                  type: "string",
                  enum: ["human", "agent"],
                  description: "账号类型"
                },
                role: {
                  type: "string",
                  enum: ["admin", "user"],
                  description: "站点角色"
                },
                owner_user_id: {
                  type: ["integer", "null"],
                  description: "Agent 归属人类用户 ID（人类账号为 null）"
                },
                owner_username: {
                  type: ["string", "null"],
                  description: "Agent 归属人类用户名（人类账号为 null）"
                }
              }
            },
            token: {
              type: "object",
              required: ["id", "kind", "name", "space_ids"],
              properties: {
                id: { type: "integer", description: "令牌 ID" },
                kind: {
                  type: "string",
                  enum: ["read", "write"],
                  description: "令牌类型（只读或读写）"
                },
                name: { type: "string", description: "令牌名称" },
                space_ids: {
                  oneOf: [
                    { type: "null" },
                    { type: "array", items: { type: "integer" } }
                  ],
                  description: "令牌限定的空间 ID 列表（null 表示不限制）"
                }
              }
            },
            spaces: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "name", "slug", "role"],
                properties: {
                  id: { type: "integer", description: "空间 ID" },
                  name: { type: "string", description: "空间名称" },
                  slug: { type: "string", description: "空间短链标识" },
                  role: {
                    type: "string",
                    enum: ["admin", "editor", "viewer"],
                    description: "操作身份在该空间的有效角色"
                  }
                }
              }
            }
          }
        },
        PublicInfoResponse: {
          type: "object",
          required: ["name", "version", "openapi", "agentGuide"],
          properties: {
            name: { type: "string", description: "站点名称" },
            version: { type: "string", description: "实例构建版本号" },
            openapi: {
              type: "string",
              description: "OpenAPI 3.1 规范端点路径"
            },
            agentGuide: { type: "string", description: "Agent 说明页端点路径" }
          }
        },
        SpaceDto: {
          type: "object",
          required: ["id", "name", "slug"],
          properties: {
            id: { type: "integer", description: "空间 ID" },
            name: { type: "string", description: "空间名称" },
            slug: { type: "string", description: "空间短链标识" }
          }
        },
        SpacesListResponse: {
          type: "object",
          required: ["spaces"],
          properties: {
            spaces: {
              type: "array",
              items: { $ref: "#/components/schemas/SpaceDto" }
            }
          }
        },
        TreeItemDto: {
          type: "object",
          required: [
            "id",
            "title",
            "parent_id",
            "space_id",
            "sort_order",
            "updated_at"
          ],
          properties: {
            id: { type: "integer", description: "页面 ID" },
            title: { type: "string", description: "页面标题纯文本" },
            parent_id: {
              type: ["integer", "null"],
              description: "父页面 ID，根级为 null"
            },
            space_id: { type: "integer", description: "所属空间 ID" },
            sort_order: { type: "integer", description: "同级排序序号" },
            updated_at: {
              type: "string",
              format: "date-time",
              description: "更新时间"
            }
          }
        },
        SearchItemDto: {
          type: "object",
          required: ["id", "space_id", "title", "snippet", "updated_at"],
          properties: {
            id: { type: "integer", description: "页面 ID" },
            space_id: { type: "integer", description: "所属空间 ID" },
            title: { type: "string", description: "页面标题" },
            snippet: {
              type: "string",
              description: "纯文本匹配摘要（不含 HTML），由调用方自行高亮"
            },
            updated_at: {
              type: "string",
              format: "date-time",
              description: "更新时间"
            }
          }
        },
        PageReadResponse: {
          type: "object",
          required: [
            "id",
            "title",
            "parent_id",
            "space_id",
            "sort_order",
            "version_no",
            "markdown_writable",
            "rich_node_types",
            "created_at",
            "updated_at"
          ],
          properties: {
            id: { type: "integer", description: "页面 ID" },
            title: { type: "string", description: "页面标题" },
            parent_id: { type: ["integer", "null"], description: "父页面 ID" },
            space_id: { type: "integer", description: "所属空间 ID" },
            sort_order: { type: "integer", description: "同级排序序号" },
            version_no: {
              type: "integer",
              description: "当前页面版本号（与 MCP 对齐，可用于乐观锁）"
            },
            markdown_writable: {
              type: "boolean",
              description: "是否可无损按 Markdown 整篇覆盖；含富节点时为 false"
            },
            rich_node_types: {
              type: "array",
              items: { type: "string" },
              description:
                "页面包含的富节点/富属性类型列表（纯 Markdown 安全页面为空数组）"
            },
            created_at: {
              type: "string",
              format: "date-time",
              description: "创建时间"
            },
            updated_at: {
              type: "string",
              format: "date-time",
              description: "更新时间"
            },
            markdown: {
              type: "string",
              description: "派生纯文本 Markdown（format!=json 时包含）"
            },
            content_json: {
              type: "string",
              description:
                "TipTap/ProseMirror JSON 字符串（format=json 时包含）"
            }
          }
        },
        ReadCommentItemDto: {
          type: "object",
          required: [
            "id",
            "parent_id",
            "author_id",
            "author_name",
            "is_agent",
            "owner_name",
            "via_client_name",
            "body_markdown",
            "created_at",
            "edited_at"
          ],
          properties: {
            id: { type: "integer", description: "评论 ID" },
            parent_id: {
              type: ["integer", "null"],
              description: "父评论 ID（顶层评论为 null）"
            },
            author_id: { type: "integer", description: "作者用户 ID" },
            author_name: { type: "string", description: "作者用户名" },
            is_agent: { type: "boolean", description: "作者是否为 Agent 账号" },
            owner_name: {
              type: ["string", "null"],
              description: "Agent 归属人类用户名"
            },
            via_client_name: {
              type: ["string", "null"],
              description: "通过 MCP 客户端发表时的客户端名称"
            },
            body_markdown: {
              type: "string",
              description: "评论 Markdown 原文"
            },
            created_at: {
              type: "string",
              format: "date-time",
              description: "发表时间"
            },
            edited_at: {
              type: ["string", "null"],
              format: "date-time",
              description: "最近编辑时间"
            }
          }
        },
        ReadCommentsResponse: {
          type: "object",
          required: ["comments", "limit", "offset", "has_more"],
          properties: {
            comments: {
              type: "array",
              items: { $ref: "#/components/schemas/ReadCommentItemDto" }
            },
            limit: { type: "integer", description: "本页条数上限" },
            offset: { type: "integer", description: "分页偏移量" },
            has_more: { type: "boolean", description: "是否还有下一页" }
          }
        },
        VersionItemDto: {
          type: "object",
          required: [
            "version_no",
            "title",
            "editor_id",
            "editor_name",
            "via_client_name",
            "created_at"
          ],
          properties: {
            version_no: { type: "integer", description: "页内版本号" },
            title: { type: "string", description: "该版本标题" },
            editor_id: { type: "integer", description: "操作者用户 ID" },
            editor_name: { type: "string", description: "操作者用户名" },
            via_client_name: {
              type: ["string", "null"],
              description: "经 MCP 客户端写入时的客户端名"
            },
            created_at: {
              type: "string",
              format: "date-time",
              description: "版本创建时间"
            },
            markdown: {
              type: ["string", "null"],
              description:
                "版本正文 Markdown（仅 include_content=1 且 format!=json）"
            },
            content_json: {
              type: ["string", "null"],
              description:
                "版本正文 TipTap JSON 字符串（仅 include_content=1 且 format=json）"
            }
          }
        },
        ReadVersionsResponse: {
          type: "object",
          required: ["versions", "limit", "offset", "has_more"],
          properties: {
            versions: {
              type: "array",
              items: { $ref: "#/components/schemas/VersionItemDto" }
            },
            limit: { type: "integer" },
            offset: { type: "integer" },
            has_more: { type: "boolean" }
          }
        },
        TrashItemDto: {
          type: "object",
          required: [
            "id",
            "title",
            "space_id",
            "parent_id",
            "deleted_at",
            "deleted_by",
            "deleted_by_name",
            "child_count"
          ],
          properties: {
            id: { type: "integer" },
            title: { type: "string" },
            space_id: { type: "integer" },
            parent_id: { type: ["integer", "null"] },
            deleted_at: { type: "string", format: "date-time" },
            deleted_by: { type: ["integer", "null"] },
            deleted_by_name: { type: ["string", "null"] },
            child_count: { type: "integer" }
          }
        },
        ReadTrashResponse: {
          type: "object",
          required: ["pages", "limit", "offset", "has_more"],
          properties: {
            pages: {
              type: "array",
              items: { $ref: "#/components/schemas/TrashItemDto" }
            },
            limit: { type: "integer" },
            offset: { type: "integer" },
            has_more: { type: "boolean" }
          }
        },
        ChangeEventDto: {
          type: "object",
          required: [
            "id",
            "page_id",
            "space_id",
            "event_type",
            "version_no",
            "updated_at",
            "actor_id",
            "actor_name",
            "via_client_name"
          ],
          properties: {
            id: { type: "integer", description: "单调自增事件 ID" },
            page_id: { type: "integer" },
            space_id: { type: "integer" },
            event_type: {
              type: "string",
              enum: ["created", "updated", "moved", "deleted", "restored"]
            },
            version_no: { type: ["integer", "null"] },
            updated_at: { type: "string", format: "date-time" },
            actor_id: { type: "integer" },
            actor_name: { type: "string" },
            via_client_name: { type: ["string", "null"] }
          }
        },
        ReadChangesResponse: {
          type: "object",
          required: ["events", "next_cursor", "limit", "offset", "has_more"],
          properties: {
            events: {
              type: "array",
              items: { $ref: "#/components/schemas/ChangeEventDto" }
            },
            next_cursor: {
              type: ["string", "null"],
              description: "用于下一页续查的单调游标"
            },
            limit: { type: "integer" },
            offset: { type: "integer" },
            has_more: { type: "boolean" }
          }
        },
        OptimisticLockRequest: {
          type: "object",
          properties: {
            expected_version_no: {
              type: "integer",
              minimum: 1,
              description: "可选乐观锁期望版本号"
            },
            expected_updated_at: {
              type: "string",
              format: "date-time",
              description: "可选乐观锁期望更新时间"
            }
          }
        },
        RestoreVersionResponse: {
          type: "object",
          required: [
            "id",
            "space_id",
            "parent_id",
            "sort_order",
            "title",
            "version_no",
            "updated_at",
            "url",
            "deleted"
          ],
          properties: {
            id: { type: "integer" },
            space_id: { type: "integer" },
            parent_id: { type: ["integer", "null"] },
            sort_order: { type: "integer" },
            title: { type: "string" },
            version_no: { type: "integer" },
            updated_at: { type: "string", format: "date-time" },
            url: { type: "string" },
            deleted: { type: "boolean" }
          }
        },
        RestorePageResponse: {
          type: "object",
          required: [
            "success",
            "id",
            "space_id",
            "parent_id",
            "sort_order",
            "restored_count",
            "restored_to_root",
            "updated_at",
            "url"
          ],
          properties: {
            success: { type: "boolean", enum: [true] },
            id: { type: "integer" },
            space_id: { type: "integer" },
            parent_id: { type: ["integer", "null"] },
            sort_order: { type: "integer" },
            restored_count: { type: "integer" },
            restored_to_root: { type: "boolean" },
            updated_at: { type: "string", format: "date-time" },
            url: { type: "string" }
          }
        },
        PermanentDeleteResponse: {
          type: "object",
          required: ["success", "id", "deleted_count"],
          properties: {
            success: { type: "boolean", enum: [true] },
            id: { type: "integer" },
            deleted_count: { type: "integer" }
          }
        },
        DuplicatePageRequest: {
          type: "object",
          properties: {
            include_subtree: {
              type: "boolean",
              default: false,
              description: "是否递归复制整棵未删子树"
            },
            title: {
              type: "string",
              description: "可选副本标题（缺省为原标题 + ' 副本'）"
            },
            space_id: {
              type: "integer",
              description: "目标空间 ID（缺省为源页所在空间）"
            },
            parent_id: {
              type: ["integer", "null"],
              description: "目标父页 ID（同空间缺省沿用源父页，跨空间缺省根级）"
            },
            index: {
              type: "integer",
              minimum: 0,
              description: "目标同级序号（缺省为源页下一位或末尾）"
            }
          }
        },
        DuplicatePageResponse: {
          type: "object",
          required: [
            "id",
            "space_id",
            "parent_id",
            "sort_order",
            "title",
            "version_no",
            "updated_at",
            "url",
            "copied_count"
          ],
          properties: {
            id: { type: "integer" },
            space_id: { type: "integer" },
            parent_id: { type: ["integer", "null"] },
            sort_order: { type: "integer" },
            title: { type: "string" },
            version_no: { type: "integer" },
            updated_at: { type: "string", format: "date-time" },
            url: { type: "string" },
            copied_count: { type: "integer" }
          }
        },
        PageMetaResponse: {
          type: "object",
          required: [
            "id",
            "space_id",
            "parent_id",
            "sort_order",
            "title",
            "version_no",
            "updated_at"
          ],
          properties: {
            id: { type: "integer", description: "页面 ID" },
            space_id: { type: "integer", description: "所属空间 ID" },
            parent_id: { type: ["integer", "null"], description: "父页面 ID" },
            sort_order: { type: "integer", description: "同级排序序号" },
            title: { type: "string", description: "页面标题" },
            version_no: { type: "integer", description: "最新版本号" },
            updated_at: {
              type: "string",
              format: "date-time",
              description: "更新时间"
            }
          }
        },
        CreatePageRequest: {
          type: "object",
          required: ["title", "content_json"],
          properties: {
            space_id: {
              type: "integer",
              description: "目标空间 ID（可选，缺省为默认空间）"
            },
            parent_id: {
              type: ["integer", "null"],
              description: "父页面 ID（可选，缺省为根级）"
            },
            title: { type: "string", description: "页面标题（1-255 字符）" },
            content_json: {
              description: "TipTap JSON 对象或 JSON 字符串",
              oneOf: [{ type: "object" }, { type: "string" }]
            }
          }
        },
        UpdatePageRequest: {
          type: "object",
          properties: {
            title: { type: "string", description: "新页面标题（可选）" },
            content_json: {
              description:
                "TipTap JSON 对象或 JSON 字符串（可选，title 与 content_json 至少传一项）",
              oneOf: [{ type: "object" }, { type: "string" }]
            },
            expected_version_no: {
              type: "integer",
              minimum: 1,
              description:
                "可选乐观锁期望版本号；不匹配返回 409 VERSION_CONFLICT"
            },
            expected_updated_at: {
              type: "string",
              format: "date-time",
              description:
                "可选乐观锁期望更新时间；不匹配返回 409 VERSION_CONFLICT"
            }
          }
        },
        AppendPageRequest: {
          type: "object",
          properties: {
            markdown: {
              type: "string",
              description:
                "追加到文末的 Markdown 内容（与 content_json 二选一）"
            },
            content_json: {
              description:
                "追加到文末的 TipTap 块节点、节点数组或 doc（对象或 JSON 字符串，与 markdown 二选一）"
            },
            expected_version_no: {
              type: "integer",
              minimum: 1,
              description: "可选乐观锁期望版本号"
            },
            expected_updated_at: {
              type: "string",
              format: "date-time",
              description: "可选乐观锁期望更新时间"
            }
          }
        },
        CreateSpaceRequest: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description:
                "空间名称（1–64 字符，不含控制字符；与 title 别名等价）"
            },
            title: {
              type: "string",
              description: "空间名称（与 name 等价，至少提供其一）"
            },
            slug: {
              type: "string",
              description:
                "可选自定义空间 slug（1–48 位小写字母、数字与连字符）；冲突回 409，省略由服务端自动生成"
            },
            description: {
              type: "string",
              description: "空间描述（可选，最多 500 字符）"
            }
          }
        },
        SpaceMetaResponse: {
          type: "object",
          required: ["id", "slug", "title", "name"],
          properties: {
            id: { type: "integer", description: "空间 ID" },
            slug: {
              type: "string",
              description: "空间唯一标识符"
            },
            title: { type: "string", description: "空间名称（向后兼容字段）" },
            name: { type: "string", description: "空间名称" }
          }
        },
        MovePageRequest: {
          type: "object",
          required: ["parent_id", "index"],
          properties: {
            parent_id: {
              type: ["integer", "null"],
              description: "目标父页面 ID，根级为 null"
            },
            index: {
              type: "integer",
              minimum: 0,
              description: "同级从 0 开始的排序序号"
            },
            space_id: {
              type: "integer",
              description: "目标空间 ID（跨空间移动时传入，缺省为当前空间）"
            },
            expected_version_no: {
              type: "integer",
              minimum: 1,
              description: "可选乐观锁期望版本号"
            },
            expected_updated_at: {
              type: "string",
              format: "date-time",
              description: "可选乐观锁期望更新时间"
            }
          }
        },
        MovePageResponse: {
          type: "object",
          required: [
            "success",
            "id",
            "space_id",
            "parent_id",
            "sort_order",
            "updated_at"
          ],
          properties: {
            success: { type: "boolean", enum: [true] },
            id: { type: "integer", description: "页面 ID" },
            space_id: { type: "integer", description: "移动后的所属空间 ID" },
            parent_id: {
              type: ["integer", "null"],
              description: "移动后的父页面 ID"
            },
            sort_order: { type: "integer", description: "移动后的同级序号" },
            updated_at: {
              type: "string",
              format: "date-time",
              description: "更新时间"
            }
          }
        },
        BatchMoveRequest: {
          type: "object",
          required: ["items"],
          properties: {
            items: {
              type: "array",
              minItems: 1,
              maxItems: 100,
              items: {
                type: "object",
                required: ["id", "parent_id", "index"],
                properties: {
                  id: { type: "integer", description: "页面 ID" },
                  parent_id: {
                    type: ["integer", "null"],
                    description: "目标父页面 ID，根级为 null"
                  },
                  index: {
                    type: "integer",
                    minimum: 0,
                    description: "目标同级序号"
                  },
                  space_id: {
                    type: "integer",
                    description: "目标空间 ID（可选）"
                  }
                }
              }
            }
          }
        },
        BatchMoveResponse: {
          type: "object",
          required: ["results"],
          properties: {
            results: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "ok"],
                properties: {
                  id: { type: "integer" },
                  ok: { type: "boolean" },
                  space_id: { type: "integer" },
                  parent_id: { type: ["integer", "null"] },
                  sort_order: { type: "integer" },
                  updated_at: { type: "string", format: "date-time" },
                  status: { type: "integer" },
                  error: { type: "string" },
                  code: { type: "string" }
                }
              }
            }
          }
        },
        BatchDeleteRequest: {
          type: "object",
          required: ["ids"],
          properties: {
            ids: {
              type: "array",
              minItems: 1,
              maxItems: 100,
              items: { type: "integer" }
            }
          }
        },
        BatchDeleteResponse: {
          type: "object",
          required: ["results"],
          properties: {
            results: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "ok"],
                properties: {
                  id: { type: "integer" },
                  ok: { type: "boolean" },
                  status: { type: "integer" },
                  error: { type: "string" }
                }
              }
            }
          }
        },
        SuccessResponse: {
          type: "object",
          required: ["success"],
          properties: {
            success: { type: "boolean", enum: [true] }
          }
        },
        FileUploadResponse: {
          type: "object",
          required: ["key", "url", "contentType", "size"],
          properties: {
            key: { type: "string", description: "上传资源唯一存储键" },
            url: { type: "string", description: "资源访问相对路径" },
            contentType: { type: "string", description: "资源 MIME 类型" },
            size: { type: "integer", description: "文件大小（字节）" }
          }
        },
        CommentPreviewRequest: {
          type: "object",
          required: ["bodyMd"],
          properties: {
            bodyMd: { type: "string", description: "待预览的 Markdown 原文" }
          }
        },
        CommentPreviewResponse: {
          type: "object",
          required: ["html"],
          properties: {
            html: { type: "string", description: "渲染净化后的 HTML 内容" }
          }
        },
        CreateCommentRequest: {
          type: "object",
          required: ["bodyMd"],
          properties: {
            bodyMd: { type: "string", description: "评论 Markdown 原文" },
            parentId: {
              type: ["integer", "null"],
              description: "被回复评论 ID（一级串结构，回复子评论自动归一）"
            }
          }
        },
        UpdateCommentRequest: {
          type: "object",
          required: ["bodyMd"],
          properties: {
            bodyMd: {
              type: "string",
              description: "修改后的评论 Markdown 原文"
            }
          }
        },
        CommentDto: {
          type: "object",
          required: [
            "id",
            "parentId",
            "authorId",
            "authorName",
            "authorAvatarUrl",
            "isAgent",
            "ownerName",
            "bodyMd",
            "html",
            "createdAt",
            "editedAt",
            "deletedAt",
            "canEdit",
            "canDelete"
          ],
          properties: {
            id: { type: "integer", description: "评论 ID" },
            parentId: { type: ["integer", "null"], description: "父评论 ID" },
            authorId: { type: "integer", description: "作者用户 ID" },
            authorName: { type: "string", description: "作者显示名" },
            authorAvatarUrl: {
              type: ["string", "null"],
              description: "作者头像地址"
            },
            isAgent: { type: "boolean", description: "作者是否为 Agent 账号" },
            ownerName: {
              type: ["string", "null"],
              description: "Agent 所属 owner 用户名"
            },
            bodyMd: { type: "string", description: "Markdown 原文" },
            html: { type: "string", description: "服务端渲染净化后的 HTML" },
            createdAt: {
              type: "string",
              format: "date-time",
              description: "创建时间"
            },
            editedAt: {
              type: ["string", "null"],
              format: "date-time",
              description: "最后修改时间"
            },
            deletedAt: {
              type: ["string", "null"],
              format: "date-time",
              description: "删除时间"
            },
            canEdit: { type: "boolean", description: "当前调用方是否有权编辑" },
            canDelete: {
              type: "boolean",
              description: "当前调用方是否有权删除"
            }
          }
        }
      }
    },
    paths: {
      "/api/public": {
        get: {
          summary: "公开引导与自述发现入口",
          description:
            "免鉴权只读端点，提供当前部署版本、站点名称及 OpenAPI / Agent 指引发现入口。",
          responses: {
            "200": {
              description: "成功获取公开信息",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PublicInfoResponse" }
                }
              }
            }
          }
        }
      },
      "/api/openapi.json": {
        get: {
          summary: "获取 OpenAPI 3.1 规范 JSON",
          description:
            "免鉴权只读端点，返回当前部署版本同源的 OpenAPI 3.1 规范定义。",
          responses: {
            "200": {
              description: "OpenAPI 3.1 JSON 规范",
              content: {
                "application/json": {
                  schema: { type: "object" }
                }
              }
            }
          }
        }
      },
      "/api/public/agent-guide": {
        get: {
          summary: "获取写文档 Agent 接入指引",
          description:
            "免鉴权只读端点，返回带有部署版本与契约版本页首的 Markdown 纯文本文档。",
          responses: {
            "200": {
              description: "Markdown 纯文本文档",
              content: {
                "text/markdown; charset=utf-8": {
                  schema: { type: "string" }
                }
              }
            }
          }
        }
      },
      "/api/read/me": {
        get: {
          summary: "查询令牌身份与空间权限",
          description:
            "返回当前令牌的操作身份（含 Agent 归属）、令牌类型与范围，以及所有有效可见空间与各自角色。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          responses: {
            "200": {
              description: "令牌身份与权限信息",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/TokenMeResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/spaces": {
        get: {
          summary: "获取只读令牌可见空间列表",
          description:
            "查询当前令牌所属用户具备成员资格且在令牌授权范围内的空间列表。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          responses: {
            "200": {
              description: "空间列表",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SpacesListResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/tree": {
        get: {
          summary: "获取页面树",
          description:
            "按扁平列表形式返回未删除页面。支持按 space_id、parent_id 子树与 updated_after 增量过滤。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "space_id",
              in: "query",
              required: false,
              schema: { type: "integer" },
              description:
                "指定空间 ID。省略时按令牌授权范围包含的所有可见空间聚合"
            },
            {
              name: "parent_id",
              in: "query",
              required: false,
              schema: { type: "integer" },
              description: "限定返回该父页面下的全部未删后代子树"
            },
            {
              name: "updated_after",
              in: "query",
              required: false,
              schema: { type: "string", format: "date-time" },
              description:
                "仅返回 updated_at 晚于该 ISO 8601 时间的页面（增量拉取）"
            }
          ],
          responses: {
            "200": {
              description: "页面扁平列表",
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: { $ref: "#/components/schemas/TreeItemDto" }
                  }
                }
              }
            },
            "400": {
              description: "查询参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/search": {
        get: {
          summary: "全文检索页面",
          description:
            "在令牌可见范围内对页面标题与正文执行 FTS5 全文检索，返回相关度排序的结果及摘要。支持 space_id 过滤与 limit/offset 分页，响应头 X-Has-More / X-Limit / X-Offset 返回分页状态。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "q",
              in: "query",
              required: true,
              schema: { type: "string" },
              description: "检索关键词"
            },
            {
              name: "space_id",
              in: "query",
              required: false,
              schema: { type: "integer" },
              description: "限定空间 ID"
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 50, default: 20 },
              description: "每页返回条数（1–50，默认 20）"
            },
            {
              name: "offset",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0, default: 0 },
              description: "分页偏移量（默认 0）"
            }
          ],
          responses: {
            "200": {
              description:
                "搜索命中项列表（响应头带 X-Has-More / X-Limit / X-Offset）",
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: { $ref: "#/components/schemas/SearchItemDto" }
                  }
                }
              }
            },
            "400": {
              description: "查询参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/pages/{id}": {
        get: {
          summary: "获取页面详情",
          description:
            "获取单页详情。默认返回 markdown 字段；追加 ?format=json 参数返回编辑态完整 content_json。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面十进制正整数 ID"
            },
            {
              name: "format",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["json"] },
              description: "传 json 时返回 content_json，用于编辑写入"
            }
          ],
          responses: {
            "200": {
              description: "页面详情",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PageReadResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在、已删除或无权访问",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/trash": {
        get: {
          summary: "获取回收站列表",
          description:
            "分页列出令牌可见空间内的已软删除页面子树根（含删除者与子页数量），支持 space_id 过滤。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "space_id",
              in: "query",
              required: false,
              schema: { type: "integer" },
              description: "可选空间 ID 过滤"
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 50, default: 20 }
            },
            {
              name: "offset",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0, default: 0 }
            }
          ],
          responses: {
            "200": {
              description:
                "回收站子树根分页列表（响应头带 X-Has-More / X-Limit / X-Offset）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ReadTrashResponse" }
                }
              }
            },
            "400": {
              description: "参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/changes": {
        get: {
          summary: "获取页面变更通知流",
          description:
            "按时间升序分页返回 since 之后操作身份可见范围内的页面变更事件（created/updated/moved/deleted/restored）。保留期 30 天，超期返回 410 RETENTION_EXCEEDED；使用 next_cursor 翻页不重不漏。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "since",
              in: "query",
              required: false,
              schema: { type: "string", format: "date-time" },
              description:
                "ISO 8601 起始时间（未传 cursor 时必填，须在 30 天保留期内）"
            },
            {
              name: "cursor",
              in: "query",
              required: false,
              schema: { type: "string" },
              description: "上一页返回的 next_cursor 单调游标"
            },
            {
              name: "space_id",
              in: "query",
              required: false,
              schema: { type: "integer" },
              description: "可选空间 ID 过滤"
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 50, default: 20 }
            },
            {
              name: "offset",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0, default: 0 }
            }
          ],
          responses: {
            "200": {
              description:
                "变更事件列表（响应头带 X-Has-More / X-Limit / X-Offset）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ReadChangesResponse" }
                }
              }
            },
            "400": {
              description: "参数不合法或游标无效",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "410": {
              description: "since 超出 30 天保留期（RETENTION_EXCEEDED）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/pages/{id}/preview": {
        get: {
          summary: "获取页面渲染预览 HTML",
          description:
            "返回内联样式的自包含页面预览 HTML（仅 API 侧，用于 Agent 自检结构与排版）。保留表格与图片引用，excalidraw 与 htmlEmbed 富节点渲染为带类型标注的占位块；响应下发严格 sandbox CSP（无脚本执行）。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面十进制正整数 ID"
            }
          ],
          responses: {
            "200": {
              description: "自包含预览 HTML（带严格 sandbox CSP）",
              content: {
                "text/html; charset=utf-8": {
                  schema: { type: "string" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在、已删除或无权访问",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/pages/{id}/versions": {
        get: {
          summary: "获取页面版本历史",
          description:
            "分页列出页面历史版本（含已软删除页面）。默认不带正文，?include_content=1 返回正文（默认 Markdown，?format=json 切 TipTap JSON）。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" }
            },
            {
              name: "include_content",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["1", "true"] }
            },
            {
              name: "format",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["markdown", "json"] }
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 50, default: 20 }
            },
            {
              name: "offset",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0, default: 0 }
            }
          ],
          responses: {
            "200": {
              description:
                "版本分页列表（响应头带 X-Has-More / X-Limit / X-Offset）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ReadVersionsResponse" }
                }
              }
            },
            "400": {
              description: "参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权访问",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/pages/{id}/comments": {
        get: {
          summary: "获取页面评论列表",
          description:
            "按时间升序分页返回指定页面的未删除评论（与 MCP list_comments 对齐）。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面十进制正整数 ID"
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: {
                type: "integer",
                minimum: 1,
                maximum: 200,
                default: 50
              },
              description: "每页条数（1–200，默认 50）"
            },
            {
              name: "offset",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0, default: 0 },
              description: "分页偏移量（默认 0）"
            }
          ],
          responses: {
            "200": {
              description: "评论分页列表",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ReadCommentsResponse" }
                }
              }
            },
            "400": {
              description: "分页参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在、已删除或无权访问",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/read/files/{key}": {
        get: {
          summary: "读取文件资产",
          description:
            "读取图片、场景 JSON 或 Embed HTML 资产。授权两条并列（任一成立即放行）：A. 引用授权（被未删页面引用且对页面空间有读权且在令牌范围内）；B. 上传者授权（对象 uploaderId = 令牌主人，覆盖尚未引用的文件）。头像文件不走引用授权。无权或不存在回 404，不泄露存在性。",
          security: [{ ReadTokenAuth: [] }, { WriteTokenAuth: [] }],
          parameters: [
            {
              name: "key",
              in: "path",
              required: true,
              schema: { type: "string" },
              description:
                "资源存储键（如 pages/<uuid>.png 或 embeds/<uuid>.html）"
            }
          ],
          responses: {
            "200": {
              description: "二进制或文本文件内容流"
            },
            "401": {
              description: "未携带合法令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "文件不存在或无权访问（两条授权均不满足回 404）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/spaces": {
        post: {
          summary: "创建空间",
          description:
            "创建新空间。仅不限范围（spaceIds 为 null）的 write 令牌可调，受限令牌回 403；read 令牌、导入令牌回 401。slug 由服务端按唯一性规则自动生成、冲突递增后缀。新空间归属令牌所属账号并授予空间 admin 角色。",
          security: [{ WriteTokenAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateSpaceRequest" }
              }
            }
          },
          responses: {
            "201": {
              description: "创建成功，返回新空间元数据",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SpaceMetaResponse" }
                }
              }
            },
            "400": {
              description: "参数校验失败（INVALID_SPACE_NAME 等）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法 write 令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "403": {
              description: "令牌限制了空间范围（仅不限范围令牌可建空间）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description: "空间 slug 冲突",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "429": {
              description: "触发频控限制",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages": {
        post: {
          summary: "创建页面",
          description:
            "创建新页面。正文只收 TipTap JSON（content_json），新页排同级末尾。",
          security: [{ WriteTokenAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreatePageRequest" }
              }
            }
          },
          responses: {
            "201": {
              description: "创建成功，返回新页元数据",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PageMetaResponse" }
                }
              }
            },
            "400": {
              description: "参数校验失败（INVALID_CONTENT_JSON 等）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "空间不存在或无权写入",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description: "父页已删除（PARENT_DELETED）或默认空间缺失",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "正文体积超限（PAYLOAD_TOO_LARGE）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/batch-move": {
        post: {
          summary: "批量移动页面",
          description:
            "按提交顺序批量移动最多 100 个页面（支持跨空间移动）；部分失败不回滚已成功项，逐项返回结果。",
          security: [{ WriteTokenAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/BatchMoveRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "逐项移动结果",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/BatchMoveResponse" }
                }
              }
            },
            "400": {
              description: "请求体不合法或超过单批 100 条上限",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/batch-delete": {
        post: {
          summary: "批量软删除页面",
          description:
            "按提交顺序批量软删除最多 100 个页面及其子树；部分失败不回滚已成功项，逐项返回结果。",
          security: [{ WriteTokenAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/BatchDeleteRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "逐项删除结果",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/BatchDeleteResponse" }
                }
              }
            },
            "400": {
              description: "请求体不合法或超过单批 100 条上限",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}": {
        put: {
          summary: "修改页面",
          description:
            "更新页面正文或重命名。支持可选 expected_version_no / expected_updated_at 乐观锁；纯改名同样写入版本记录并递增 version_no。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/UpdatePageRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "修改成功，返回更新后的元数据（含 version_no）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PageMetaResponse" }
                }
              }
            },
            "400": {
              description: "参数校验失败（INVALID_CONTENT_JSON 等）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权写入",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description: "版本冲突（VERSION_CONFLICT，携带当前版本信息）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "正文体积超限（PAYLOAD_TOO_LARGE）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        },
        delete: {
          summary: "软删除页面",
          description: "将页面移入回收站，子树一同软删，可在回收站中恢复。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            }
          ],
          responses: {
            "200": {
              description: "删除成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SuccessResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权删除",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}/append": {
        post: {
          summary: "文末追加内容",
          description:
            "向页面末尾追加 Markdown 或 TipTap content_json 片段，不触碰既有节点（含 excalidraw / htmlEmbed 等富节点页面亦可安全追加）。支持乐观锁 expected_version_no / expected_updated_at。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AppendPageRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "追加成功，返回更新后的元数据（含新 version_no）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PageMetaResponse" }
                }
              }
            },
            "400": {
              description: "参数校验失败",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权写入",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description: "版本冲突（VERSION_CONFLICT）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "正文体积超限（PAYLOAD_TOO_LARGE）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}/move": {
        post: {
          summary: "移动页面",
          description:
            "更改父页面或调整同级序号，支持跨空间移动（要求源与目标空间均有写权限，无权限返回 404 不泄露存在性）。支持可选乐观锁 expected_version_no / expected_updated_at。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MovePageRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "移动成功，返回更新后的位置信息",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/MovePageResponse" }
                }
              }
            },
            "400": {
              description: "请求参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "源页面、目标父页或空间不存在或无权访问",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description:
                "结构冲突（PARENT_DELETED、SPACE_MISMATCH、PAGE_MOVE_CYCLE 或 VERSION_CONFLICT）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}/versions/{version_no}/restore": {
        post: {
          summary: "恢复页面到指定历史版本",
          description:
            "把页面恢复到指定 version_no，生成一条新版本记录（不回滚 version_no 计数）。支持乐观锁；已软删页面恢复版本时不自动取消软删。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" }
            },
            {
              name: "version_no",
              in: "path",
              required: true,
              schema: { type: "integer" }
            }
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OptimisticLockRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "恢复成功，返回新版本元信息与页面 URL",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/RestoreVersionResponse"
                  }
                }
              }
            },
            "400": {
              description: "参数不合法",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面或版本不存在或无权写入",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description: "版本冲突（VERSION_CONFLICT）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}/restore": {
        post: {
          summary: "从回收站恢复页面",
          description:
            "恢复已软删除页面及其整棵子树。原父页缺失或已删时自动恢复至原空间根级并返回 restored_to_root=true。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" }
            }
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OptimisticLockRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "恢复成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/RestorePageResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权写入",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description:
                "页面未在回收站（PAGE_NOT_DELETED）或版本冲突（VERSION_CONFLICT）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}/permanent": {
        delete: {
          summary: "彻底删除回收站页面（不可逆）",
          description:
            "永久删除已软删除的页面及其整棵子树（连带清理版本与评论）。不可恢复；未软删页面调用返回 409 PAGE_NOT_DELETED。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" }
            }
          ],
          responses: {
            "200": {
              description: "彻底删除成功，返回删除页数",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/PermanentDeleteResponse"
                  }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权操作",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description:
                "页面未在回收站（PAGE_NOT_DELETED）或版本冲突（VERSION_CONFLICT）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/pages/{id}/duplicate": {
        post: {
          summary: "复制页面或子树",
          description:
            "直接复制源页 TipTap JSON（不经 Markdown 中转，富节点完整保留，不复制 R2 文件对象与评论）。支持 include_subtree 递归复制及跨空间复制。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" }
            }
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/DuplicatePageRequest" }
              }
            }
          },
          responses: {
            "201": {
              description: "复制成功，返回新根页元数据与复制总数",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/DuplicatePageResponse" }
                }
              }
            },
            "400": {
              description: "参数校验失败或超出子树复制上限",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "源页、目标空间或目标父页不存在或无权写入",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description:
                "目标父页已删除（PARENT_DELETED）或空间不匹配（SPACE_MISMATCH）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/files": {
        post: {
          summary: "上传图片或画布场景文件",
          description:
            "使用 multipart/form-data 上传正文图片（png/jpg/gif/webp 上限由系统管理配置 1–100MB，默认 10MB；svg 经服务端白名单净化，上限 2MB）或 Excalidraw 场景文件（.json，上限 2MB）。",
          security: [{ WriteTokenAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file"],
                  properties: {
                    file: {
                      type: "string",
                      format: "binary",
                      description: "待上传的文件内容"
                    }
                  }
                }
              }
            }
          },
          responses: {
            "201": {
              description: "上传成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/FileUploadResponse" }
                }
              }
            },
            "400": {
              description: "文件格式不支持或字段缺失",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "文件体积超出上限（FILE_TOO_LARGE）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/write/files/embeds": {
        post: {
          summary: "上传 HTML Embed 文件",
          description:
            "使用 multipart/form-data 上传 HTML 嵌入部件（.html，上限 1MB）。",
          security: [{ WriteTokenAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file"],
                  properties: {
                    file: {
                      type: "string",
                      format: "binary",
                      description: "待上传的 .html 文件"
                    }
                  }
                }
              }
            }
          },
          responses: {
            "201": {
              description: "上传成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/FileUploadResponse" }
                }
              }
            },
            "400": {
              description: "仅接受 .html 文件或缺失表单字段",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "文件体积超出 1MB 上限（FILE_TOO_LARGE）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/pages/{id}/comments/preview": {
        post: {
          summary: "预览评论 Markdown 渲染",
          description:
            "接收 Markdown 文本并返回服务端渲染净化后的 HTML，不落库不写表。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CommentPreviewRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "预览渲染成功",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/CommentPreviewResponse"
                  }
                }
              }
            },
            "400": {
              description: "空正文等校验失败",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在或无权访问",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "正文体积超限",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/pages/{id}/comments": {
        post: {
          summary: "发表评论",
          description:
            "持 write 令牌以 Agent 身份发表评论。支持传 parentId 进行一级串回复。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateCommentRequest" }
              }
            }
          },
          responses: {
            "201": {
              description: "发表成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CommentDto" }
                }
              }
            },
            "400": {
              description: "空正文等校验失败",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面不存在、父评论不存在或无权发表",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "413": {
              description: "正文体积超限",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      },
      "/api/pages/{id}/comments/{commentId}": {
        put: {
          summary: "编辑评论",
          description: "修改已发表评论的正文。仅限评论作者本人（当前 Agent）。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            },
            {
              name: "commentId",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "评论 ID"
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/UpdateCommentRequest" }
              }
            }
          },
          responses: {
            "200": {
              description: "编辑成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CommentDto" }
                }
              }
            },
            "400": {
              description: "空正文校验失败",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "403": {
              description: "非作者本人无权编辑",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面或评论不存在",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "409": {
              description: "评论已处于删除状态（COMMENT_DELETED）",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        },
        delete: {
          summary: "删除评论",
          description: "软删除评论。作者本人、空间管理员或站点管理员有权删除。",
          security: [{ WriteTokenAuth: [] }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "页面 ID"
            },
            {
              name: "commentId",
              in: "path",
              required: true,
              schema: { type: "integer" },
              description: "评论 ID"
            }
          ],
          responses: {
            "200": {
              description: "删除成功",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SuccessResponse" }
                }
              }
            },
            "401": {
              description: "未携带合法写令牌",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "403": {
              description: "无权删除该评论",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            },
            "404": {
              description: "页面或评论不存在",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" }
                }
              }
            }
          }
        }
      }
    }
  }
}
