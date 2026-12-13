"""Domain APIRouter modules extracted from ``geolibre_server_api.main``."""

from geolibre_server_api.routers.context import AppContext
from geolibre_server_api.routers.groups import build_groups_router
from geolibre_server_api.routers.organizations import build_organizations_router
from geolibre_server_api.routers.projects import build_projects_router
from geolibre_server_api.routers.public_pages import build_public_pages_router
from geolibre_server_api.routers.transfers import build_transfers_router

__all__ = [
    "AppContext",
    "build_groups_router",
    "build_organizations_router",
    "build_projects_router",
    "build_public_pages_router",
    "build_transfers_router",
]
