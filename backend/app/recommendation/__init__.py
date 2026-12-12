"""Recommendation module for student job matching (staged pipeline).

Import-free on purpose: importing `app.recommendation` must not drag the
pipeline (scikit-learn, embeddings, onnxruntime) into a process that only
wants a leaf module such as `app.recommendation.scorers.temporal_scorer`.
The package exposes no attributes of its own: import the submodule you need,
for example `from app.recommendation.service import get_recommendations`.
"""
