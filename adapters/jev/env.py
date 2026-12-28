"""Startup configuration for authenticated Jev commands."""
import argparse
import os


def require_api_key(parser: argparse.ArgumentParser) -> str:
    key = os.environ.get("TYPESAFE_API_KEY")
    if not key:
        parser.error("TYPESAFE_API_KEY is required")
    if not key.isascii() or not key.isprintable() or " " in key:
        parser.error("TYPESAFE_API_KEY must contain only visible ASCII characters")
    return key
