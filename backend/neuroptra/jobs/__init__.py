"""Imaging work that takes longer than a request.

``runner`` queues jobs and ``execution`` runs one, in whichever process the configured backend
puts it. The database row of a job is the only source of truth: queues may lose or repeat a
message, processes may die, and a job still runs to its end exactly once or says why not.
"""
