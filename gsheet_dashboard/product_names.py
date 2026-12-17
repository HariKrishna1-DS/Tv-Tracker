"""Recover known portal labels in older captures without guessing shared prefixes."""
import re


# Deliberately omit e.g. Preliminary Re.. (Resale or Refi Short),
# Extended Updat.. (Update or Update Datedown) and Home Builder L.. .
_LABELS = {
    'attorney appro': 'Attorney Approval',
    'clientrev': 'ClientReview',
    'current owner ': 'Current Owner w/ Commitment',
    'document retri': 'Document Retrieval',
    'external updat': 'External Update',
    'full title for': 'Full Title Foreclosure',
    'home builder u': 'Home Builder Update',
    'legal & vestin': 'Legal & Vesting',
    'quality contro': 'Quality Control',
    'update current': 'Update Current Owner',
    'update full ti': 'Update Full Title',
    'update legal &': 'Update Legal & Vesting',
    'update two own': 'Update Two Owner',
    'update w/ requ': 'Update w/ Required Effective Date',
}


def full_product(value):
    if not isinstance(value, str):
        return value
    label = value.strip()
    if label.endswith(('..', '…')):
        prefix = re.sub(r'\s+', ' ', label.rstrip('.…').casefold())
        return _LABELS.get(prefix, label)
    return label


def product_rows(rows):
    """Normalize only the decoded copy. The stored capture stays intact."""
    for row in rows:
        if 'Product' in row:
            row['Product'] = full_product(row['Product'])
    return rows
